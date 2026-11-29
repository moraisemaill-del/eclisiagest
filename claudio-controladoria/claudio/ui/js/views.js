// Telas. Cada função recebe o contêiner da página e o estado da aplicação.
// Nenhuma tela inventa dado: o que não existe ainda aparece como vazio, com o motivo.

import { api } from "./api.js";
import { ask, deadlineCell, empty, figure, fmt, h, table } from "./dom.js";

const MODE_SENTENCE = {
  manual: "Modo manual. O Cláudio só age quando você manda.",
  autonomous: "Modo autônomo. O Cláudio acompanha os painéis e executa o que foi previamente aprovado.",
  paused: "Operações autônomas pausadas. Nada novo começa até você retomar.",
};

// ---------------------------------------------------------------- visão geral
function overview(page, app) {
  const body = h("div", {});
  page.append(body);

  async function paint(status) {
    if (!status) return;
    const { judicial: j, administrative: a } = status.panels;
    const history = await api.get("/api/autonomy/history?limit=6").catch(() => ({ events: [] }));
    body.replaceChildren(
      h("p", { class: "lede" }, MODE_SENTENCE[status.autonomy.mode]),
      h("div", { class: "split" },
        h("section", {},
          h("h2", {}, "Intimações judiciais", h("a", { href: "#/judicial" }, "Abrir painel")),
          h("div", { class: "figures" }, figure(j.open, "abertas"), figure(j.overdue, "vencidas", "alert"),
            figure(j.due_soon, "vencem em 3 dias", "accent"), figure(j.awaiting_authorization, "aguardam você", "accent"))),
        h("section", {},
          h("h2", {}, "Intimações administrativas", h("a", { href: "#/administrativo" }, "Abrir painel")),
          h("div", { class: "figures" }, figure(a.open, "abertas"), figure(a.overdue, "vencidas", "alert"),
            figure(a.due_soon, "vencem em 3 dias", "accent"), figure(a.awaiting_authorization, "aguardam você", "accent")))),
      h("section", { class: "section" },
        h("h2", {}, "Operações", h("a", { href: "#/automacoes" }, "Ver todas")),
        h("div", { class: "figures" }, figure(status.queues.running, "em execução", "accent"),
          figure(status.queues.planned, "planejadas"), figure(status.queues.suspended, "suspensas"),
          figure(status.queues.awaiting_authorization, "aguardando autorização", "accent"),
          figure(status.queues.needs_treatment, "precisam de tratamento", "alert"))),
      h("section", { class: "section" },
        h("h2", {}, "Últimas mudanças de modo", h("a", { href: "#/auditoria" }, "Abrir auditoria")),
        historyTable(history.events)));
  }

  app.listeners.add(paint);
  paint(app.status);
}

function historyTable(events) {
  if (!events.length) return h("p", { class: "muted" }, "Nenhuma mudança registrada.");
  return table([
    { label: "Quando", cell: (e) => fmt.dateTime(e.at) },
    { label: "Pedido", cell: (e) => e.requested_label },
    { label: "Resultado", cell: (e) => outcomeTag(e) },
    { label: "Quem", cell: (e) => e.user || (e.actor_kind === "system" ? "sistema" : "não identificado") },
    { label: "Por onde", cell: (e) => e.origin_label },
  ], events);
}

function outcomeTag(e) {
  if (e.outcome === "applied") return h("span", { class: "tag", dataset: { tone: "strong" } }, `passou a ${e.to_label}`);
  if (e.outcome === "rejected") return h("span", { class: "tag", dataset: { tone: "rejected" }, title: e.detail?.message || "" }, "recusado");
  return h("span", { class: "tag" }, "sem efeito");
}

// ---------------------------------------------------------------- painéis
function panel(config) {
  return function (page, app) {
    const figures = h("div", { class: "figures" });
    const search = h("input", { class: "input", type: "search", placeholder: config.searchHint, "aria-label": "Buscar" });
    const scope = h("select", { "aria-label": "Situação" },
      h("option", { value: "" }, "Em aberto"),
      config.statuses.map(([value, label]) => h("option", { value }, label)),
      h("option", { value: "*" }, "Todas, inclusive encerradas"));
    const list = h("div", {});
    page.append(figures, h("div", { class: "toolbar" }, search, scope), list);
    let drawer = null;

    function closeDrawer() {
      if (drawer) drawer.remove();
      drawer = null;
    }

    async function open(row) {
      closeDrawer();
      const item = await api.get(`${config.api}/intimations/${row.id}`);
      drawer = h("aside", { class: "drawer", role: "dialog", "aria-label": "Detalhe da intimação" },
        h("header", {}, h("h3", {}, config.title(item)),
          h("button", { class: "btn btn-quiet", type: "button", onclick: closeDrawer }, "Fechar")),
        h("dl", {}, config.facts(item).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v ?? "—")])),
        item.pending_issues.length > 0 && [h("h4", {}, "Pendências"),
          h("ul", {}, item.pending_issues.map((p) => h("li", {}, p)))],
        h("h4", {}, "Teor"), h("pre", {}, item.content),
        h("h4", {}, "Tarefas"),
        item.tasks.length
          ? table([{ label: "Tarefa", cell: (t) => t.title }, { label: "Responsável", cell: (t) => t.responsible || "—" },
              { label: "Prazo", cell: (t) => fmt.day(t.due_date) }, { label: "Situação", cell: (t) => t.status }], item.tasks)
          : h("p", { class: "muted" }, "Nenhuma tarefa vinculada."));
      document.getElementById("work").append(drawer);
      drawer.querySelector("button").focus();
    }

    async function load() {
      const params = new URLSearchParams();
      if (search.value.trim()) params.set("q", search.value.trim());
      if (scope.value === "*") params.set("only_open", "false");
      else if (scope.value) params.set("status", scope.value);
      const [summary, data] = await Promise.all([
        api.get(`${config.api}/summary`), api.get(`${config.api}/intimations?${params}`)]);
      figures.replaceChildren(...config.figures(summary));
      const filtered = search.value.trim() || scope.value;
      list.replaceChildren(data.items.length
        ? table(config.columns, data.items, open)
        : filtered
          ? h("p", { class: "muted" }, "Nenhuma intimação corresponde a esse filtro.")
          : empty(config.emptyTitle, ...config.emptyText));
    }

    let typing = null;
    search.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(load, 250); });
    scope.addEventListener("change", load);
    const onKey = (e) => { if (e.key === "Escape") closeDrawer(); };
    document.addEventListener("keydown", onKey);
    app.listeners.add(load);
    load();
    return () => { closeDrawer(); document.removeEventListener("keydown", onKey); };
  };
}

const judicial = panel({
  api: "/api/judicial",
  searchHint: "Processo, tribunal ou responsável",
  statuses: [["nova", "Novas"], ["em_analise", "Em análise"], ["aguardando_providencia", "Aguardando providência"],
    ["aguardando_autorizacao", "Aguardando autorização"], ["em_andamento", "Em andamento"], ["concluida", "Concluídas"]],
  figures: (s) => [figure(s.open, "abertas"), figure(s.new, "novas", "accent"), figure(s.overdue, "vencidas", "alert"),
    figure(s.due_soon, "vencem em 3 dias", "accent"), figure(s.awaiting_authorization, "aguardam autorização", "accent"),
    figure(s.without_deadline, "sem prazo"), figure(s.without_responsible, "sem responsável"),
    figure(s.without_process, "sem processo identificado")],
  columns: [
    { label: "Prazo", cell: (i) => deadlineCell(i.deadline) },
    { label: "Processo", cell: (i) => i.process_number || h("span", { class: "tag" }, "não identificado") },
    { label: "Tribunal e unidade", cell: (i) => [i.court, i.court_unit].filter(Boolean).join(", ") || "—" },
    { label: "Tipo", cell: (i) => i.kind_label },
    { label: "Situação", cell: (i) => i.status_label },
    { label: "Responsável", cell: (i) => i.responsible || h("span", { class: "tag" }, "sem responsável") },
    { label: "Recebida", cell: (i) => fmt.dateTime(i.received_at) },
  ],
  title: (i) => i.process_number || "Processo não identificado",
  facts: (i) => [["Situação", i.status_label], ["Tipo", i.kind_label], ["Prazo", fmt.day(i.deadline)],
    ["Base do prazo", i.deadline_basis], ["Tribunal", i.court], ["Unidade", i.court_unit],
    ["Responsável", i.responsible], ["Advogados", (i.lawyers || []).join(", ") || null],
    ["Providência", i.required_action], ["Recebida em", fmt.dateTime(i.received_at)], ["Fonte", i.source]],
  emptyTitle: "Nenhuma intimação judicial registrada",
  emptyText: ["Este painel é preenchido pelas fontes autorizadas de intimações, que ainda não foram conectadas (Fase 11).",
    "O Cláudio não cria intimações de exemplo: enquanto não houver fonte real, a fila fica vazia."],
});

const administrative = panel({
  api: "/api/administrative",
  searchHint: "Órgão, assunto, protocolo ou responsável",
  statuses: [["recebida", "Recebidas"], ["classificada", "Classificadas"], ["em_analise", "Em análise"],
    ["aguardando_providencia", "Aguardando providência"], ["aguardando_autorizacao", "Aguardando autorização"],
    ["em_acompanhamento", "Em acompanhamento"], ["encerrada", "Encerradas"]],
  figures: (s) => [figure(s.open, "abertas"), figure(s.received, "recebidas", "accent"), figure(s.overdue, "vencidas", "alert"),
    figure(s.due_soon, "vencem em 3 dias", "accent"), figure(s.awaiting_authorization, "aguardam autorização", "accent"),
    figure(s.without_due_date, "sem data-limite"), figure(s.without_responsible, "sem responsável"),
    figure(s.unclassified, "sem classificação")],
  columns: [
    { label: "Data-limite", cell: (i) => deadlineCell(i.due_date) },
    { label: "Órgão", cell: (i) => i.agency || h("span", { class: "tag" }, "não identificado") },
    { label: "Assunto", cell: (i) => i.subject || "—" },
    { label: "Classificação", cell: (i) => i.classification || h("span", { class: "tag" }, "sem classificação") },
    { label: "Protocolo", cell: (i) => i.protocol_number || "—" },
    { label: "Situação", cell: (i) => i.status_label },
    { label: "Responsável", cell: (i) => i.responsible || h("span", { class: "tag" }, "sem responsável") },
  ],
  title: (i) => i.subject || i.agency || "Intimação administrativa",
  facts: (i) => [["Situação", i.status_label], ["Órgão", i.agency], ["Assunto", i.subject],
    ["Classificação", i.classification], ["Protocolo", i.protocol_number], ["Interessado", i.interested_party],
    ["Data-limite", fmt.day(i.due_date)], ["Base da data", i.due_date_basis],
    ["Exigências", (i.requirements || []).join("; ") || null], ["Responsável", i.responsible],
    ["Recebida em", fmt.dateTime(i.received_at)], ["Fonte", i.source]],
  emptyTitle: "Nenhuma intimação administrativa registrada",
  emptyText: ["Este painel tem fila, regras e indicadores próprios, separados do judicial.",
    "Será preenchido quando as fontes administrativas autorizadas forem conectadas (Fase 11)."],
});

// ---------------------------------------------------------------- central de comando
const QUICK = ["Cláudio, aja sozinho.", "Cláudio, não aja sozinho.",
  "Cláudio, pause todas as operações autônomas.", "Cláudio, qual o modo atual?"];

function central(page, app) {
  const log = h("div", { class: "log", "aria-live": "polite", id: "conversa" });
  const input = h("input", { class: "input", type: "text", placeholder: "Escreva uma ordem para o Cláudio",
    "aria-label": "Comando", autocomplete: "off", maxlength: 4000 });
  const aside = h("div", { class: "aside" });

  function paintLog() {
    log.replaceChildren(...(app.conversation.length ? app.conversation.map((t) =>
      h("div", { class: "turn", dataset: { who: t.who, kind: t.kind || "" } },
        h("small", {}, `${t.who === "you" ? app.user.name : "Cláudio"}, ${fmt.time(t.at)}`), h("p", {}, t.text)))
      : [h("p", { class: "muted" },
        "Escreva uma ordem ou uma pergunta. Os comandos de autonomia são tratados pelo próprio Cláudio; o restante vai para o motor de inteligência, se estiver configurado.")]));
    log.scrollTop = log.scrollHeight;
  }

  async function send(text) {
    text = text.trim();
    if (!text) return;
    input.value = "";
    app.conversation.push({ who: "you", text, at: new Date().toISOString() });
    paintLog();
    try {
      const result = await api.post("/api/command", { text, origin: "text" });
      app.conversation.push({ who: "claudio", text: result.message, kind: result.kind, at: new Date().toISOString() });
    } catch (err) {
      app.conversation.push({ who: "claudio", text: err.message, kind: "rejected", at: new Date().toISOString() });
    }
    paintLog();
    await app.refresh();
    input.focus();
  }

  async function paintAside(status) {
    if (!status) return;
    const { judicial: j, administrative: a } = status.panels;
    const history = await api.get("/api/autonomy/history?limit=5").catch(() => ({ events: [] }));
    const line = (label, value) => h("li", {}, h("span", {}, label), h("b", {}, value));
    aside.replaceChildren(
      h("section", {}, h("h2", {}, "Painel judicial"), h("ul", {}, line("Abertas", j.open),
        line("Vencidas", j.overdue), line("Vencem em 3 dias", j.due_soon), line("Aguardam autorização", j.awaiting_authorization))),
      h("section", {}, h("h2", {}, "Painel administrativo"), h("ul", {}, line("Abertas", a.open),
        line("Vencidas", a.overdue), line("Vencem em 3 dias", a.due_soon), line("Aguardam autorização", a.awaiting_authorization))),
      h("section", {}, h("h2", {}, "Execuções"), h("ul", {}, line("Em execução", status.queues.running),
        line("Planejadas", status.queues.planned), line("Para tratar", status.queues.needs_treatment))),
      h("section", {}, h("h2", {}, "Histórico de autonomia"),
        h("ul", {}, history.events.map((e) => h("li", {},
          h("span", {}, `${fmt.dateTime(e.at)}, ${e.origin_label}`), outcomeTag(e))))));
  }

  page.append(h("div", { class: "console" },
    h("div", { class: "talk" }, log,
      h("div", { class: "quick" }, QUICK.map((q) => h("button", { type: "button", onclick: () => send(q) }, q))),
      h("form", { class: "composer", onsubmit: (e) => { e.preventDefault(); send(input.value); } }, input,
        h("button", { class: "btn", type: "button", disabled: true, title: "A voz entra na Fase 10" }, "Falar"),
        h("button", { class: "btn btn-primary", type: "submit" }, "Enviar"))),
    aside));
  app.listeners.add(paintAside);
  paintLog();
  paintAside(app.status);
  input.focus();
}

// ---------------------------------------------------------------- automações
function automations(page, app) {
  const body = h("div", {});
  page.append(body);

  async function decide(op, action) {
    let payload;
    if (action === "treat") {
      const note = await ask("Registrar tratamento", `O que foi feito com “${op.title}”?`);
      if (!note) return;
      payload = { note };
    }
    try {
      await api.post(`/api/operations/${op.id}/${action}`, payload);
    } catch (err) {
      app.say(err.message, "error");
    }
    await app.refresh();
  }

  async function paint(status) {
    if (!status) return;
    const ops = await api.get("/api/operations");
    const engine = status.engine;
    body.replaceChildren(
      h("p", { class: "lede" }, status.indicators.engine.label + "."),
      h("h2", {}, "Rotinas de acompanhamento"),
      engine.routines.length
        ? table([{ label: "Rotina", cell: (r) => r.title }, { label: "Painel", cell: (r) => r.panel },
            { label: "Última execução", cell: (r) => fmt.dateTime(r.last_run_at) },
            { label: "Situação", cell: (r) => (r.failing
              ? h("span", { class: "tag", dataset: { tone: "alert" }, title: r.last_error }, "em falha")
              : h("span", { class: "tag" }, "normal")) }], engine.routines)
        : empty("Nenhuma rotina configurada",
          "As rotinas de acompanhamento dos painéis são registradas nas Fases 7, 8 e 12, junto com as fontes reais.",
          "Sem rotinas, ativar o modo autônomo não inicia nenhuma atividade."),
      h("section", { class: "section" }, h("h2", {}, "Operações"),
        ops.items.length
          ? table([
              { label: "Criada", cell: (o) => fmt.dateTime(o.created_at) },
              { label: "Operação", cell: (o) => o.title },
              { label: "Painel", cell: (o) => o.panel },
              { label: "Origem", cell: (o) => (o.origin === "autonomous" ? "autônoma" : "comando") },
              { label: "Situação", cell: (o) => [h("span", { class: "tag", dataset: {
                  tone: o.requires_treatment ? "alert" : o.status === "awaiting_authorization" ? "accent" : null } },
                  o.status_label), o.status_note && h("div", { class: "muted" }, o.status_note)] },
              { label: "Etapas", cell: (o) => (o.steps_total ? `${o.steps_done} de ${o.steps_total}` : "—") },
              { label: "", cell: (o) => h("div", { class: "row-actions" },
                o.status === "awaiting_authorization" && [
                  h("button", { class: "btn btn-primary", type: "button", onclick: () => decide(o, "authorize") }, "Autorizar"),
                  h("button", { class: "btn", type: "button", onclick: () => decide(o, "reject") }, "Recusar")],
                o.requires_treatment &&
                  h("button", { class: "btn", type: "button", onclick: () => decide(o, "treat") }, "Registrar tratamento")) },
            ], ops.items)
          : h("p", { class: "muted" }, "Nenhuma operação registrada.")));
  }

  app.listeners.add(paint);
  paint(app.status);
}

// ---------------------------------------------------------------- auditoria
function audit(page) {
  const seal = h("p", { class: "lede" }, "Conferindo a cadeia de registros…");
  const list = h("div", {});
  page.append(seal, list);

  (async () => {
    const [check, data] = await Promise.all([api.get("/api/audit/verify"), api.get("/api/audit?limit=200")]);
    seal.textContent = check.ok
      ? `Trilha íntegra: ${check.entries} registros encadeados, nenhum alterado ou removido.`
      : `Trilha violada no registro ${check.broken_at_seq}: ${check.problem}.`;
    if (!check.ok) seal.classList.add("error");
    list.replaceChildren(table([
      { label: "Nº", cell: (e) => e.seq },
      { label: "Quando", cell: (e) => fmt.dateTime(e.at) },
      { label: "Quem", cell: (e) => e.actor || (e.actor_kind === "system" ? "sistema" : "não identificado") },
      { label: "Ação", cell: (e) => e.action },
      { label: "Detalhes", cell: (e) => (e.data
        ? h("details", {}, h("summary", {}, "ver"), h("pre", {}, JSON.stringify(e.data, null, 2))) : "—") },
      { label: "Hash", cell: (e) => h("span", { class: "mono", title: e.hash }, e.hash.slice(0, 12)) },
    ], data.items));
  })();
}

// ---------------------------------------------------------------- configurações
function settings(page, app) {
  const body = h("div", {});
  page.append(body);

  async function paint() {
    const current = await api.get("/api/autonomy/settings");
    const can = app.user.can_control_autonomy;
    const startup = h("input", { type: "checkbox", id: "start-autonomous", checked: Boolean(current.startup_policy), disabled: !can });
    const voice = h("select", { id: "voice-activation", disabled: !can },
      [["confirm", "Pedir confirmação falada antes de ativar"], ["allowed", "Ativar direto quando a fala for nítida"],
        ["disabled", "Não permitir ativação por voz"]]
        .map(([value, label]) => h("option", { value, selected: current.voice_activation === value }, label)));
    const saved = h("span", { class: "muted", role: "status" });

    async function save() {
      try {
        await api.put("/api/autonomy/settings", { start_autonomous: startup.checked, voice_activation: voice.value });
        saved.textContent = "Configurações salvas.";
      } catch (err) {
        saved.textContent = err.message;
      }
    }

    const brain = await api.get("/api/brain/status");
    const verdict = h("p", { role: "status", id: "brain-test-result" }, brain.label + ".");
    const brainBox = h("div", { class: "settings" },
      h("h2", {}, "Motor de inteligência"),
      h("p", {}, "Endereço, chave e modelo são definidos na instalação (arquivo .env). A chave nunca é exibida."),
      h("dl", { class: "facts" }, [["Endereço", brain.endpoint + (brain.official_api ? " (API oficial da Anthropic)" : brain.local ? " (serviço neste computador)" : "")],
        ["Modelo configurado", brain.model || "nenhum"], ["Chave", brain.has_key ? "configurada" : "não configurada"],
        ["Trava de modelo", brain.model_lock ? "ligada: resposta de outro modelo é descartada" : "desligada"],
        ["Último modelo que respondeu", brain.last_model || "nenhum ainda"],
        ["Respostas descartadas por troca de modelo", brain.drifts]].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
      verdict,
      h("button", { class: "btn", type: "button", disabled: app.user.role === "viewer", onclick: async (e) => {
        const button = e.currentTarget;  // só vale durante o clique; guardar antes de esperar a resposta
        button.disabled = true;
        verdict.textContent = "Testando…";
        try {
          const r = await api.post("/api/brain/test");
          verdict.textContent = r.message;
          verdict.className = r.ok ? "" : "error";
        } catch (err) { verdict.textContent = err.message; verdict.className = "error"; }
        button.disabled = false;
        await app.refresh();
      } }, "Testar conexão"));

    body.replaceChildren(
      h("div", { class: "settings" },
        h("h2", {}, "Autonomia"),
        h("p", {}, "Estas escolhas são registradas na auditoria com o seu nome."),
        h("label", { class: "check" }, startup, h("span", {},
          h("strong", {}, "Iniciar já em modo autônomo ao ligar o computador"), h("br", {}),
          "Sem esta aprovação, o Cláudio sempre inicia em modo manual.",
          current.startup_policy && h("span", { class: "muted" },
            ` Aprovado por ${current.startup_policy.approved_by_name} em ${fmt.dateTime(current.startup_policy.approved_at)}.`))),
        h("label", { class: "field" }, h("span", {}, "Ativação do modo autônomo por voz"), voice,
          h("small", {}, "Desativar e pausar por voz funcionam sempre, sem confirmação.")),
        h("button", { class: "btn btn-primary", type: "button", onclick: save, disabled: !can }, "Salvar configurações"),
        " ", saved,
        !can && h("p", { class: "muted" }, "Somente quem tem permissão de controle altera estas configurações.")),
      brainBox,
      h("div", { class: "settings" },
        h("h2", {}, "Conta"),
        h("p", {}, `${app.user.name}, perfil ${{ owner: "titular", operator: "operador", viewer: "consulta" }[app.user.role]}.`)));
  }

  paint();
}

// ---------------------------------------------------------------- base de conhecimento
function knowledge(page, app) {
  const figures = h("div", { class: "figures" });
  const picker = h("input", { type: "file", multiple: true, accept: ".txt,.md,.docx,.pdf", hidden: true, id: "kb-files" });
  const origin = h("input", { class: "input", type: "text", placeholder: "Notebook ou pasta de origem (opcional)",
    "aria-label": "Origem dos documentos", maxlength: 200 });
  const search = h("input", { class: "input", type: "search", placeholder: "Título, código ou trecho do texto", "aria-label": "Buscar" });
  const status = h("select", { "aria-label": "Situação" }, [["", "Todas as situações"], ["pending", "Pendentes de aprovação"],
    ["approved", "Aprovadas"], ["rejected", "Recusadas"], ["revoked", "Revogadas"]].map(([v, l]) => h("option", { value: v }, l)));
  const results = h("ul", { class: "results", "aria-live": "polite" });
  const conflicts = h("div", {});
  const list = h("div", {});
  const owner = app.user.role === "owner";
  const writer = app.user.role !== "viewer";
  let options = null;
  let drawer = null;

  page.append(figures,
    h("div", { class: "toolbar" },
      h("button", { class: "btn btn-primary", type: "button", disabled: !writer, onclick: () => picker.click() }, "Importar documentos"),
      picker, origin, search, status),
    results, conflicts, list);

  const closeDrawer = () => { if (drawer) drawer.remove(); drawer = null; };
  const fail = (err) => app.say(err.message, "error");

  picker.addEventListener("change", async () => {
    const lines = [];
    for (const file of picker.files) {
      const params = new URLSearchParams({ filename: file.name });
      if (origin.value.trim()) params.set("origin", origin.value.trim());
      try {
        const r = await api.post(`/api/knowledge/import?${params}`, file);
        const parts = [r.duplicate ? "já estava na base; nada foi duplicado"
          : `${r.items_created} ${r.items_created === 1 ? "orientação criada, pendente" : "orientações criadas, pendentes"} de classificação e aprovação`];
        if (r.skipped_duplicates) parts.push(`${r.skipped_duplicates} trecho(s) repetido(s) ignorado(s)`);
        lines.push(h("li", {}, `${file.name}: ${parts.join("; ")}.`));
        if (r.flags.includes("instrucao_de_autonomia")) {
          lines.push(h("li", { dataset: { kind: "warn" } },
            `${file.name} contém uma frase de controle de autonomia. Foi guardada como texto e não alterou o modo de operação.`));
        }
      } catch (err) {
        lines.push(h("li", { dataset: { kind: "error" } }, `${file.name}: ${err.message}`));
      }
    }
    picker.value = "";
    results.replaceChildren(...lines);
    await app.refresh();
  });

  async function act(fn) {
    try { await fn(); } catch (err) { fail(err); }
    await app.refresh();
  }

  async function open(row) {
    closeDrawer();
    const item = await api.get(`/api/knowledge/items/${row.id}`);
    const shown = item.versions.find((v) => v.version === item.pending_version) || item.versions.find((v) => v.version === item.current_version) || item.versions[0];
    const category = h("select", { "aria-label": "Categoria", disabled: !writer },
      options.categories.map((o) => h("option", { value: o.value, selected: o.value === item.category }, o.label)));
    const scope = h("select", { "aria-label": "Fluxo", disabled: !writer },
      options.scopes.map((o) => h("option", { value: o.value, selected: o.value === item.scope }, o.label)));
    const reopen = () => open(row);
    drawer = h("aside", { class: "drawer", role: "dialog", "aria-label": "Orientação" },
      h("header", {}, h("h3", {}, `${item.code}, ${item.title}`),
        h("button", { class: "btn btn-quiet", type: "button", onclick: closeDrawer }, "Fechar")),
      h("dl", {}, [["Situação", item.approval_label], ["Versão em vigor", item.current_version || "nenhuma"],
        ["Versão pendente", item.pending_version || "nenhuma"], ["Fonte", item.source],
        ["Atualizada em", fmt.dateTime(item.updated_at)]].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
      h("h4", {}, "Classificação"),
      h("div", { class: "classify" }, category, scope),
      h("div", { class: "actions" },
        h("button", { class: "btn", type: "button", disabled: !writer, onclick: () => act(async () => {
          await api.put(`/api/knowledge/items/${item.id}/classification`, { category: category.value, scope: scope.value });
          await reopen();
        }) }, "Salvar classificação"),
        item.pending_version && h("button", { class: "btn btn-primary", type: "button", disabled: !owner, onclick: () => act(async () => {
          await api.post(`/api/knowledge/items/${item.id}/approve?version=${item.pending_version}`);
          await reopen();
        }) }, `Aprovar versão ${item.pending_version}`),
        item.pending_version && h("button", { class: "btn", type: "button", disabled: !owner, onclick: () => act(async () => {
          const note = await ask("Recusar versão", "Motivo da recusa (opcional).", { required: false, confirm: "Recusar" });
          if (note === null) return;
          await api.post(`/api/knowledge/items/${item.id}/reject?version=${item.pending_version}`, { note });
          await reopen();
        }) }, "Recusar"),
        item.approval_status === "approved" && h("button", { class: "btn", type: "button", disabled: !owner, onclick: () => act(async () => {
          const note = await ask("Revogar orientação", "Por que esta orientação deixa de valer?", { confirm: "Revogar" });
          if (!note) return;
          await api.post(`/api/knowledge/items/${item.id}/revoke`, { note });
          await reopen();
        }) }, "Revogar")),
      !owner && h("p", { class: "muted" }, "Somente o titular aprova, recusa ou revoga."),
      item.conflicts.filter((c) => c.status === "open").length > 0 && [h("h4", {}, "Conflitos abertos"),
        h("ul", {}, item.conflicts.filter((c) => c.status === "open").map((c) => h("li", {}, c.description)))],
      h("h4", {}, `Texto da versão ${shown.version} (${shown.approval_label.toLowerCase()})`),
      h("pre", {}, shown.content),
      h("h4", {}, "Histórico de versões"),
      h("ul", { class: "versions" }, item.versions.map((v) => h("li", {},
        `Versão ${v.version}, ${v.approval_label.toLowerCase()}, ${fmt.dateTime(v.created_at)}`,
        v.proposed_by && `, proposta por ${v.proposed_by}`, v.change_note && h("div", { class: "muted" }, v.change_note),
        v.decision_note && h("div", { class: "muted" }, `Decisão: ${v.decision_note}`)))));
    document.getElementById("work").append(drawer);
    drawer.querySelector("button").focus();
  }

  async function load() {
    options = options || await api.get("/api/knowledge/options");
    const params = new URLSearchParams();
    if (search.value.trim()) params.set("q", search.value.trim());
    if (status.value) params.set("status", status.value);
    const [s, data, open_] = await Promise.all([api.get("/api/knowledge/summary"),
      api.get(`/api/knowledge/items?${params}`), api.get("/api/knowledge/conflicts")]);
    figures.replaceChildren(figure(s.approved, "aprovadas"), figure(s.awaiting_approval, "aguardando aprovação", "accent"),
      figure(s.unclassified, "sem classificação", "accent"), figure(s.open_conflicts, "conflitos abertos", "alert"),
      figure(s.sources, "documentos importados"));
    conflicts.replaceChildren(...(open_.items.length ? [h("h2", {}, "Conflitos abertos"),
      table([{ label: "Conflito", cell: (c) => c.description },
        { label: "Apontado por", cell: (c) => c.detected_by },
        { label: "", cell: (c) => h("button", { class: "btn", type: "button", disabled: !owner, onclick: () => act(async () => {
          const note = await ask("Encerrar conflito", "Qual orientação prevalece e por quê?");
          if (!note) return;
          await api.post(`/api/knowledge/conflicts/${c.id}/resolve`, { note });
        }) }, "Registrar solução") }], open_.items), h("p", {})] : []));
    const filtered = search.value.trim() || status.value;
    list.replaceChildren(data.items.length
      ? table([{ label: "Código", cell: (i) => i.code }, { label: "Título", cell: (i) => i.title },
          { label: "Categoria", cell: (i) => (i.category === "nao_classificado" ? h("span", { class: "tag" }, "sem classificação") : i.category_label) },
          { label: "Fluxo", cell: (i) => (i.scope === "indefinido" ? h("span", { class: "tag" }, "não definido") : i.scope_label) },
          { label: "Situação", cell: (i) => [h("span", { class: "tag", dataset: { tone: i.approval_status === "approved" ? "strong" : i.pending_version ? "accent" : null } },
            i.approval_label), i.approval_status === "approved" && i.pending_version && h("span", { class: "tag", dataset: { tone: "accent" } }, "nova versão pendente"),
            i.in_conflict && h("span", { class: "tag", dataset: { tone: "alert" } }, "em conflito")] },
          { label: "Versão", cell: (i) => i.current_version || "—" },
          { label: "Fonte", cell: (i) => i.source },
          { label: "Atualizada", cell: (i) => fmt.dateTime(i.updated_at) }], data.items, open)
      : filtered ? h("p", { class: "muted" }, "Nenhuma orientação corresponde a esse filtro.")
        : empty("Base de conhecimento vazia",
          "Importe os arquivos originais que alimentam o seu notebook: .txt, .md, .docx ou .pdf com texto.",
          "Cada documento vira uma ou mais orientações pendentes. Nada vale antes de você classificar e aprovar.",
          "O Cláudio não inventa regra: sem orientação aprovada, ele registra a situação como pendência."));
  }

  let typing = null;
  search.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(load, 250); });
  status.addEventListener("change", load);
  const onKey = (e) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) closeDrawer(); };
  document.addEventListener("keydown", onKey);
  app.listeners.add(load);
  load();
  return () => { closeDrawer(); document.removeEventListener("keydown", onKey); };
}

// ---------------------------------------------------------------- seções de fases futuras
function later(title, phase, text, needs) {
  return function (page) {
    page.append(empty(title, `Entra na ${phase}. ${text}`,
      needs && h("div", {}, h("p", {}, "Para essa fase, o Cláudio vai precisar de:"), h("ul", {}, needs.map((n) => h("li", {}, n))))));
  };
}

export const views = {
  "visao-geral": overview,
  judicial,
  administrativo: administrative,
  central,
  automacoes: automations,
  auditoria: audit,
  configuracoes: settings,
  memoria: later("Memória ainda não disponível", "Fase 5",
    "Aqui ficará o que o Cláudio guarda entre conversas, com a origem de cada lembrança e a opção de apagar."),
  conhecimento: knowledge,
  integracoes: later("Nenhuma integração conectada", "Fase 11",
    "Cada integração terá autenticação, permissões, registro de execução e verificação de disponibilidade próprios.",
    ["A definição das fontes autorizadas de intimações", "O token da API do ADVBox",
      "A chave da API da Anthropic (Fase 5)"]),
  notificacoes: later("Notificações ainda não disponíveis", "Fase 12",
    "Alertas de novas intimações, prazos e exceções aparecerão aqui. Por ora, o que exige a sua atenção está em Automações."),
};
