/**
 * Object-source tabs are labelled with the object name alone, the way DataGrip
 * labels a package or routine editor tab. The object identity is what tells
 * these tabs apart; a routine's parameter signature is far too long for a tab
 * and belongs in the tooltip.
 *
 * The signature stays on `objectSource.signature` (it is part of the tab's
 * identity and de-duplication key) and only reaches the label when the user
 * turns on "Show Procedure Parameters in Tab Titles".
 */
export function objectSourceTabTitle(name: string, objectType?: string, signature?: string, showSignature = false): string {
  const signaturePart = showSignature && objectType === "PROCEDURE" && signature ? `(${signature})` : "";
  return `${name}${signaturePart}`;
}

/**
 * The titles a source tab can be created with automatically — the current
 * `name` / `name(params)` as well as the earlier `name (DDL)` and
 * `Source - name(params)` forms, so restored tabs adopt the new label.
 *
 * A source tab is created with `customTitle: true` (the title is not a plain
 * connection label), so recognising these generated forms is what tells an
 * auto-labelled tab apart from one the user renamed.
 */
export function isAutoObjectSourceTabTitle(title: string, source: { name: string; objectType?: string; signature?: string }): boolean {
  const name = source.name;
  if (title === objectSourceTabTitle(name)) return true;
  if (source.objectType === "PROCEDURE" && !!source.signature && title === objectSourceTabTitle(name, source.objectType, source.signature, true)) return true;
  if (title === `${name} (DDL)`) return true;
  if (source.objectType === "PROCEDURE" && !!source.signature && title === `${name}(${source.signature}) (DDL)`) return true;
  const legacy = `Source - ${name}`;
  if (title === legacy) return true;
  return source.objectType === "PROCEDURE" && !!source.signature && title === `${legacy}(${source.signature})`;
}
