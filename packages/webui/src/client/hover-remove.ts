// The way a × that takes something off asks to be pressed (DR-0043 §9, §13;
// DR-0082 §7): where a pointer can hover, the × (class `hover-remove`) shows
// only while a modifier is held or it has the focus (app.css); where nothing
// hovers it is not shown, and a long touch on the thing (`contextmenu`) asks
// with this before it goes.

/** Whether a long touch on the thing may take it off: only where nothing
 * hovers, and only once the person accepts `message`. */
export function confirmRemoveOnLongTouch(message: string): boolean {
  return window.matchMedia("(hover: none)").matches && window.confirm(message);
}
