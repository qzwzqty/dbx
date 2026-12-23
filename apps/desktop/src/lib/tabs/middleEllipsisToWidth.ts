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
