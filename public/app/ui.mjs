// DOM helpers, icons, and the static screens of index.html.

import { t } from "/i18n.js";

export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(2)) {
    if (c === null || c === undefined) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

// Line icons on a 24-unit grid; colour, size and stroke come from .icon in
// app.css. Drawn here because the emoji and symbol characters they replace look
// different on every system and are missing on some.
const ICONS = {
  listen: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11",
  download: "M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14",
  saved: "M5 19.5h14M6.5 10.5l4 4 7.5-8.5",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4",
  list: "M4.5 7h15M4.5 12h15M4.5 17h15",
  bookmark: "M7 4.5h10v15l-5-4-5 4z",
  close: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  play: "M8 5.5v13l10.5-6.5z",
  pause: "M9 6v12M15 6v12",
  back: "M18 6v12l-8.5-6zM6 6v12",
  forward: "M6 6v12l8.5-6zM18 6v12",
  moon: "M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z",
};

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

const closeButton = (onclick) => el("button", { class: "iconbtn", title: t("ui.close"), onclick }, icon("close"));

export const panelHead = (title, onclose) => el("div", { class: "toc-head" }, el("span", {}, title), closeButton(onclose));

// a dismissable notice floating at the bottom of the reader
export function showNote(text, ...actions) {
  $("#toVoice")?.remove(); // same spot; the player puts it back afterwards
  const note = el("div", { class: "jumpnote" },
    el("span", { class: "jumpnote-text" }, text), ...actions, closeButton(() => note.remove()));
  document.body.append(note);
  return note;
}

// A small form over the page. `onsubmit` gets the trimmed values; what it throws
// is shown in the form, which stays open. `aside` is content beside the fields,
// `extra` below them.
export function formDialog({ title, hint, aside, fields, extra, onsubmit }) {
  const inputs = fields.map(({ label, ...attrs }) => el("input", { type: "text", autocomplete: "off", ...attrs }));
  const error = el("p", { class: "form-error small", role: "alert" });
  const save = el("button", { class: "btn" }, t("ui.save"));
  const submit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    save.textContent = t("ui.saving");
    error.textContent = "";
    try {
      await onsubmit(...inputs.map((input) => input.value.trim()));
      dialog.close();
    } catch (err) {
      error.textContent = err.message;
      save.disabled = false;
      save.textContent = t("ui.save");
      inputs[0].focus(); // disabling the button dropped the focus
    }
  };
  const dialog = el("dialog", { "aria-label": title, onclose: () => dialog.remove() },
    el("form", { onsubmit: submit },
      el("h2", {}, title),
      hint ? el("p", { class: "muted small" }, hint) : null,
      el("div", { class: aside ? "form-split" : null },
        aside ? el("div", { class: "form-aside" }, aside) : null,
        el("div", {}, inputs.map((input, i) => el("label", { class: "field" }, el("span", {}, fields[i].label), input)), extra)),
      error,
      el("div", { class: "form-actions" },
        el("button", { class: "quiet", type: "button", onclick: () => dialog.close() }, t("ui.cancel")), save)));
  document.body.append(dialog);
  dialog.showModal();
}

export function isStandalone() {
  return matchMedia("(display-mode: standalone)").matches || Boolean(navigator.standalone);
}

// The screens are static sections in index.html; raising one lowers the
// rest. The reader is not a screen: buildReaderShell renders into
// #readerRoot and lowers them all (id = null). Raising a screen also
// clears the reader's DOM, so a failed initReader cannot leave a
// half-built shell behind the message it fails into.
export function showScreen(id) {
  for (const s of document.querySelectorAll("#app > section")) s.hidden = s.id !== id;
  if (!id) return;
  $("#readerRoot").replaceChildren();
  setLoading(false);
}

// The one loading sign. It is up from the first paint and stays up from one
// step of an open to the next, so it neither jumps nor restarts between them.
export function setLoading(on) {
  $("#spinner").hidden = !on;
}

export function renderMessage(title, children = []) {
  $("#msgTitle").textContent = title;
  $("#msgTitle").hidden = !title;
  // filter, because replaceChildren stringifies a bare null into "null"
  $("#msgBody").replaceChildren(...[children].flat().filter((c) => c != null));
  showScreen("msgScreen");
}
