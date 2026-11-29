// Construção de DOM sem innerHTML: texto de intimações e documentos nunca é interpretado como HTML.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value") el.value = value;
    else if (key === "checked" || key === "disabled" || key === "selected") el[key] = Boolean(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const dateOnly = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: "UTC" });
const timeOnly = new Intl.DateTimeFormat("pt-BR", { timeStyle: "short" });

export const fmt = {
  dateTime: (iso) => (iso ? dateTime.format(new Date(iso)) : "—"),
  time: (iso) => (iso ? timeOnly.format(new Date(iso)) : "—"),
  // Datas de prazo vêm como AAAA-MM-DD e não têm fuso: formatar em UTC evita "voltar um dia".
  day: (ymd) => (ymd ? dateOnly.format(new Date(`${ymd}T00:00:00Z`)) : "—"),
  daysUntil(ymd) {
    if (!ymd) return null;
    const today = new Date();
    const base = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((Date.parse(`${ymd}T00:00:00Z`) - base) / 86400000);
  },
};

export function deadlineCell(ymd) {
  const days = fmt.daysUntil(ymd);
  if (days === null) return h("span", { class: "tag" }, "sem prazo");
  if (days < 0) return h("span", { class: "tag", dataset: { tone: "alert" } }, `${fmt.day(ymd)}, vencido`);
  if (days === 0) return h("span", { class: "tag", dataset: { tone: "strong" } }, `${fmt.day(ymd)}, hoje`);
  if (days <= 3) return h("span", { class: "tag", dataset: { tone: "accent" } }, `${fmt.day(ymd)}, em ${days} d`);
  return fmt.day(ymd);
}

export function figure(value, label, tone) {
  return h("div", { class: "figure", dataset: { tone: value > 0 ? tone : null, zero: String(value === 0) } },
    h("b", {}, value), h("span", {}, label));
}

export function table(columns, rows, onRow) {
  return h("div", { class: "table-wrap" },
    h("table", {},
      h("thead", {}, h("tr", {}, columns.map((c) => h("th", { scope: "col" }, c.label)))),
      h("tbody", {}, rows.map((row) => {
        const tr = h("tr", {}, columns.map((c) => h("td", {}, c.cell(row))));
        if (onRow) {
          tr.tabIndex = 0;
          tr.addEventListener("click", () => onRow(row));
          tr.addEventListener("keydown", (e) => { if (e.key === "Enter") onRow(row); });
        }
        return tr;
      }))));
}

export function empty(title, ...paragraphs) {
  return h("div", { class: "empty" }, h("h3", {}, title), paragraphs.map((p) => (p instanceof Node ? p : h("p", {}, p))));
}

// Pergunta um texto numa caixa da própria página (não depende de window.prompt, que nem toda janela nativa oferece).
export function ask(title, label, { required = true, confirm = "Confirmar" } = {}) {
  return new Promise((resolve) => {
    const input = h("textarea", { class: "input", rows: 3, required, "aria-label": label });
    const close = (value) => { dialog.close(); dialog.remove(); resolve(value); };
    const dialog = h("dialog", { class: "ask" },
      h("form", { onsubmit: (e) => { e.preventDefault(); close(input.value.trim() || (required ? null : "")); } },
        h("h3", {}, title), h("p", {}, label), input,
        h("div", { class: "ask-actions" },
          h("button", { class: "btn btn-quiet", type: "button", onclick: () => close(null) }, "Cancelar"),
          h("button", { class: "btn btn-primary", type: "submit" }, confirm))));
    dialog.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}
