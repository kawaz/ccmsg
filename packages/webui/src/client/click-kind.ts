// What a click on an area that answers a press of its own is (a Timeline
// item, a session row, a markdown heading that folds its section, a code
// frame that shows its copy button, the page outside the input panel): a
// press of a control in it, the end of a text choice, or a press of the area.
//
// One list of controls and one reading of the choice for every such area, so
// that what a press does not take is the same everywhere: a control's press
// is the control's, and a click that ends a drag choosing text is the
// choice's (a comment on a range starts from it), not a press of the area.

/** The elements whose press is their own: a link, a button, a field, a
 * disclosure's summary. */
const CONTROLS = "a[href], button, input, textarea, select, summary";

export type ClickKind = "control" | "choice" | "area";

/** What `event` (a click being dispatched) is to the element it is heard on
 * (`currentTarget`): `control` when it landed in a control inside that
 * element (or on what is not an element), `choice` when it ends a text
 * choice (the document's selection is not collapsed), `area` otherwise. */
export function clickKind(event: MouseEvent): ClickKind {
  const { target, currentTarget } = event;
  const on =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (on === null) return "control";
  const control = on.closest(CONTROLS);
  if (control !== null && (!(currentTarget instanceof Node) || currentTarget.contains(control))) {
    return "control";
  }
  const choice = on.ownerDocument.getSelection();
  return choice !== null && !choice.isCollapsed ? "choice" : "area";
}
