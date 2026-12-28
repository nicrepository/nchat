/*
 * First-paint half of the redesign's appearance (issue #1383).
 *
 * Loaded as a blocking classic script from index.html, so a dark page is dark
 * before anything is drawn. It has to be a file: the CSP allows no inline script.
 * src/redesign/appearance.ts owns every change after load; appearance.boot.test.ts
 * holds the two to the same answer.
 *
 * `?visual=novo` turns the redesign on in this browser and `?visual=atual` turns
 * it off. The parameter only picks a look, and is dropped from the address so a
 * reload does not undo a later choice.
 */
(function () {
  var root = document.documentElement;
  var storage = null;
  try {
    storage = window.localStorage;
  } catch {
    // Storage refused: the parameter still works for this page.
  }

  function read(key) {
    try {
      return storage && storage.getItem(key);
    } catch {
      return null;
    }
  }

  var url = new URL(window.location.href);
  var asked = url.searchParams.get("visual");
  var redesign = read("nchat.appearance.redesign") === "on";
  if (asked === "novo" || asked === "atual") {
    redesign = asked === "novo";
    try {
      if (storage) storage.setItem("nchat.appearance.redesign", redesign ? "on" : "off");
    } catch {
      // Same as above.
    }
    url.searchParams.delete("visual");
    window.history.replaceState(window.history.state, "", url.href);
  }
  if (!redesign) return;

  var theme = read("nchat.appearance.theme");
  if (theme !== "light" && theme !== "dark") {
    theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  root.dataset.ui = "redesign";
  root.dataset.theme = theme;
})();
