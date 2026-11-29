// Moldura da aplicação: sessão, navegação, barra de estado e chave de modo.
// O modo exibido vem sempre do backend (/api/status e eventos); a interface não guarda estado próprio.

import { api } from "./api.js";
import { fmt, h } from "./dom.js";
import { views } from "./views.js";

const root = document.getElementById("app");

const NAV = [
  { id: "visao-geral", label: "Visão geral" },
  { id: "judicial", label: "Intimações judiciais", count: (s) => s.panels.judicial.open },
  { id: "administrativo", label: "Intimações administrativas", count: (s) => s.panels.administrative.open },
  { id: "central", label: "Central de comando" },
  { divider: true },
  { id: "memoria", label: "Memória", later: "em breve" },
  { id: "conhecimento", label: "Base de conhecimento", count: (s) => s.knowledge.awaiting_approval + s.knowledge.open_conflicts },
  { id: "automacoes", label: "Automações", count: (s) => s.queues.needs_treatment + s.queues.awaiting_authorization },
  { id: "integracoes", label: "Integrações", later: "fase 11" },
  { id: "notificacoes", label: "Notificações", later: "fase 12" },
  { id: "auditoria", label: "Auditoria" },
  { id: "configuracoes", label: "Configurações" },
];

const MODES = [
  { mode: "manual", label: "MANUAL", action: "deactivate", hint: "Desativar a autonomia: o Cláudio só age quando você manda" },
  { mode: "autonomous", label: "AUTÔNOMO", action: "activate", hint: "Ativar a autonomia: o Cláudio trabalha sozinho dentro das permissões" },
  { mode: "paused", label: "PAUSADO", action: "pause", hint: "Pausar as operações autônomas" },
];

const SIGNALS = [["claude", "Inteligência"], ["services", "Serviços"], ["engine", "Motor"],
                 ["microphone", "Microfone"], ["integrations", "Integrações"], ["queues", "Filas"]];

export const app = {
  user: null,
  status: null,
  notice: null,
  listeners: new Set(),
  conversation: [], // histórico persistente chega na Fase 9; por ora vale enquanto a janela estiver aberta

  async refresh() {
    try {
      this.status = await api.get("/api/status");
      this.offline = false;
    } catch (err) {
      if (err.status === 401) return start();
      this.offline = true;
    }
    paintChrome();
    for (const fn of this.listeners) fn(this.status);
  },

  say(message, kind = "info") {
    this.notice = { message, kind };
    paintChrome();
  },

  async setMode(action) {
    try {
      const result = await api.post(`/api/autonomy/${action}`);
      this.say(result.message);
    } catch (err) {
      this.say(err.message, "error");
    }
    await this.refresh();
  },
};

// ---------- entrada ----------
async function start() {
  let me;
  try {
    me = await api.get("/api/auth/me");
  } catch (err) {
    root.className = "boot";
    root.replaceChildren(h("p", {}, err.message, " ", h("button", { class: "btn", onclick: start }, "Tentar de novo")));
    return;
  }
  if (me.needs_setup) return gate("setup");
  if (!me.user) return gate("login");
  app.user = me.user;
  await enter();
}

function gate(kind) {
  const error = h("p", { class: "error", role: "alert" });
  const setup = kind === "setup";
  const form = h("form", { class: "gate-form", onsubmit: submit },
    h("h2", {}, setup ? "Primeiro acesso" : "Entrar"),
    h("p", {}, setup
      ? "Crie a conta do titular. É ela que autoriza e desautoriza o Cláudio a agir sozinho."
      : "Identifique-se para comandar o Cláudio."),
    error,
    setup && field("display_name", "Seu nome", "text", { autocomplete: "name", minlength: 2 }),
    field("username", "Usuário", "text", { autocomplete: "username", minlength: 3 }),
    field("password", "Senha", "password", { autocomplete: setup ? "new-password" : "current-password", minlength: 8 },
      setup && "Pelo menos 8 caracteres."),
    h("button", { class: "btn btn-primary", type: "submit" }, setup ? "Criar conta e entrar" : "Entrar"));

  async function submit(event) {
    event.preventDefault();
    error.textContent = "";
    const data = Object.fromEntries(new FormData(form));
    try {
      const result = await api.post(setup ? "/api/auth/setup" : "/api/auth/login", data);
      app.user = result.user;
      await enter();
    } catch (err) {
      error.textContent = err.message;
    }
  }

  root.className = "gate";
  root.replaceChildren(
    h("div", { class: "gate-side" },
      h("div", {}, h("h1", {}, "CLÁUDIO"), h("p", {}, "Controladoria Inteligente")),
      h("p", {}, "Inicia sempre em modo manual. A autonomia é ligada e desligada por você.")),
    form);
  form.querySelector("input").focus();
}

function field(name, label, type, attrs, help) {
  return h("label", { class: "field" }, h("span", {}, label),
    h("input", { name, type, required: true, ...attrs }), help && h("small", {}, help));
}

// ---------- moldura ----------
let chrome = null;

async function enter() {
  const title = h("h1", {});
  const signals = h("ul", { class: "signals", "aria-label": "Estado dos serviços" });
  const modeSwitch = h("div", { class: "switch", role: "group", "aria-label": "Modo de operação" },
    MODES.map((m) => h("button", { type: "button", dataset: { mode: m.mode }, title: m.hint,
      onclick: (e) => { if (e.currentTarget.getAttribute("aria-pressed") !== "true") app.setMode(m.action); } }, m.label)));
  const since = h("span", { class: "mode-since", id: "mode-since" });
  const notice = h("div", { class: "notice", role: "status", "aria-live": "polite", hidden: true });
  const nav = h("ul", { class: "nav" });
  const main = h("main", { class: "main", id: "main", tabindex: "-1" });
  const shell = h("div", { class: "shell" },
    h("nav", { class: "rail", "aria-label": "Seções" },
      h("div", { class: "brand" }, h("strong", {}, "CLÁUDIO"), h("span", {}, "Controladoria Inteligente")),
      nav,
      h("div", { class: "who" }, h("strong", {}, app.user.name),
        app.user.can_control_autonomy ? "pode controlar a autonomia" : "sem permissão de controle da autonomia",
        h("div", {}, h("button", { type: "button", onclick: logout }, "Sair")))),
    h("div", { class: "stage" },
      h("div", {},
        h("header", { class: "bar" }, title, signals,
          h("div", { class: "mode" }, modeSwitch, since)),
        notice),
      h("div", { class: "work", id: "work" }, main)));
  chrome = { shell, title, signals, modeSwitch, since, notice, nav, main };
  root.className = "";
  root.replaceChildren(shell);

  await app.refresh();
  window.addEventListener("hashchange", route);
  route();
  listen();
}

function paintChrome() {
  if (!chrome || !app.status) return;
  const { autonomy, indicators } = app.status;
  chrome.shell.dataset.mode = autonomy.mode;
  for (const button of chrome.modeSwitch.children) {
    const active = button.dataset.mode === autonomy.mode;
    button.setAttribute("aria-pressed", String(active));
  }
  chrome.modeSwitch.dataset.current = autonomy.label;
  chrome.since.textContent = `desde ${fmt.dateTime(autonomy.changed_at)}, por ${autonomy.changed_by || "sistema"}, via ${autonomy.origin_label}`;

  chrome.signals.replaceChildren(...SIGNALS.map(([key, name]) => {
    const info = app.offline && key === "services"
      ? { state: "error", label: "Serviço local sem resposta" } : indicators[key];
    return h("li", { class: "signal", dataset: { state: info.state, signal: key }, title: info.label,
      "aria-label": `${name}: ${info.label}` }, h("i", { "aria-hidden": "true" }), h("span", {}, name));
  }));

  const current = location.hash.replace("#/", "") || "visao-geral";
  chrome.nav.replaceChildren(...NAV.map((item) => {
    if (item.divider) return h("li", { role: "presentation" }, h("hr", {}));
    const count = item.count ? item.count(app.status) : 0;
    return h("li", {}, h("a", { href: `#/${item.id}`, "aria-current": item.id === current ? "page" : null },
      item.label,
      count > 0 ? h("span", { class: "count" }, count) : item.later && h("span", { class: "later" }, item.later)));
  }));

  if (app.notice) {
    chrome.notice.hidden = false;
    chrome.notice.dataset.kind = app.notice.kind;
    chrome.notice.replaceChildren(h("p", {}, app.notice.message),
      h("button", { type: "button", onclick: () => { app.notice = null; paintChrome(); } }, "Fechar"));
  } else {
    chrome.notice.hidden = true;
  }
}

let leave = null;

function route() {
  const id = location.hash.replace("#/", "") || "visao-geral";
  const item = NAV.find((n) => n.id === id) || NAV[0];
  if (leave) leave();
  app.listeners.clear();
  chrome.title.textContent = item.label;
  document.title = `${item.label} — Cláudio`;
  const page = h("div", { class: "page" });
  chrome.main.replaceChildren(page);
  leave = (views[item.id] || views["visao-geral"])(page, app) || null;
  paintChrome();
}

// ---------- tempo real ----------
function listen() {
  let timer = null;
  const soon = () => { clearTimeout(timer); timer = setTimeout(() => app.refresh(), 120); };
  const source = new EventSource("/api/events");
  for (const topic of ["autonomy.changed", "autonomy.event", "operations.changed", "engine.changed", "knowledge.changed", "brain.changed"]) {
    source.addEventListener(topic, soon);
  }
  // Rede de segurança: se o fluxo de eventos cair, o estado em tela ainda se corrige sozinho.
  setInterval(() => app.refresh(), 10000);
}

async function logout() {
  await api.post("/api/auth/logout").catch(() => {});
  location.hash = "";
  location.reload();
}

start();
