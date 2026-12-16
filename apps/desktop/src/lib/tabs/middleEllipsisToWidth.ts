/**
 * Fits `text` into `maxWidth` by shortening its middle, keeping both ends.
 *
 * DataGrip truncates long object names this way (`add_proce...ons_policy`), which
 * keeps a tab readable when several objects share a prefix. The caller supplies
 * `measure`, so the function stays pure and testable without a DOM.
 */
export function middleEllipsisToWidth(text: string, maxWidth: number, measure: (candidate: string) => number): string {
  if (maxWidth <= 0 || measure(text) <= maxWidth) return text;
  const characters = Array.from(text);
  if (characters.length <= 1) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidth) return "";
  // Shorten until the candidate fits; binary search keeps the widest one that does.
  let low = 0;
  let high = characters.length - 1;
  let best = ellipsis;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const head = Math.ceil(count / 2);
    const tail = count - head;
    const candidate = `${characters.slice(0, head).join("")}${ellipsis}${tail > 0 ? characters.slice(-tail).join("") : ""}`;
    if (measure(candidate) <= maxWidth) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best;
}

/** The trailing marker object-source tabs carry; it is never ellipsized away. */
export const OBJECT_SOURCE_TAB_TITLE_TAIL = " (DDL)";

/**
 * Middle-ellipsizes the object name while keeping the ` (DDL)` marker intact,
 * so a narrow tab still says what kind of tab it is.
 */
export function middleEllipsisKeepingTail(text: string, maxWidth: number, measure: (candidate: string) => number): string {
  if (!text.endsWith(OBJECT_SOURCE_TAB_TITLE_TAIL)) return middleEllipsisToWidth(text, maxWidth, measure);
  const name = text.slice(0, -OBJECT_SOURCE_TAB_TITLE_TAIL.length);
  const tail = OBJECT_SOURCE_TAB_TITLE_TAIL;
  const budget = maxWidth - measure(tail);
  if (budget <= 0) return middleEllipsisToWidth(text, maxWidth, measure);
  return `${middleEllipsisToWidth(name, budget, measure)}${tail}`;
}
