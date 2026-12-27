"use strict";
const $ = id => document.getElementById(id);
const main = document.querySelector("main");
const dialog = document.querySelector("dialog");
const projects = $("projects"), entities = $("entities");
const ALL = "*";
let observations = [], page = 1, pending, revision = 0;
const pageSize = 10;

function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + id);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}
function setIcon(button, id, label) {
  button.classList.add("icon");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.replaceChildren(icon(id));
}
function stat(label, count, id) {
  const box = document.createElement("div");
  box.append(icon(id), element("span", label), element("b", count.toLocaleString("en-US")));
  return box;
}
function connection(state, text) {
  $("connection").dataset.state = state;
  $("connection").textContent = text;
  $("refresh").disabled = state === "loading";
}
function theme(dark) {
  document.documentElement.classList.toggle("dark", dark);
  setIcon($("theme"), dark ? "sun" : "moon", dark ? "Light mode" : "Dark mode");
}
theme((localStorage.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark");
$("theme").onclick = () => {
  const dark = !document.documentElement.classList.contains("dark");
  theme(dark);
  localStorage.theme = dark ? "dark" : "light";
};

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}
async function api(action, data = {}) {
  const response = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Memory-UI": "1" },
    body: JSON.stringify({ action, ...data }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
function updateTimes() {
  for (const time of document.querySelectorAll("article time")) {
    const seconds = (Date.now() - Date.parse(time.dateTime)) / 1000;
    const unit = [["year",31536000],["month",2592000],["day",86400],["hour",3600],["minute",60]]
      .find(([, size]) => Math.abs(seconds) >= size);
    time.textContent = unit ? relative.format(Math.trunc(-seconds / unit[1]), unit[0]) : "just now";
  }
}
setInterval(updateTimes, 60000);
function goTo(number) {
  page = number;
  render();
  document.querySelector(".list-heading").scrollIntoView();
}
function render() {
  const term = $("search").value.trim().toLowerCase();
  const rows = observations.filter(row =>
    (!entities.value || (entities.value === "project" ? row.entity_name === null :
      row.entity_name === entities.value.slice(1))) &&
    `${row.project ?? ""} ${row.entity_name ?? ""} ${row.content}`.toLowerCase().includes(term));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  page = Math.max(1, Math.min(page, pages));
  $("list").replaceChildren();
  for (const row of rows.slice((page - 1) * pageSize, page * pageSize)) {
    const card = document.createElement("article");
    const header = document.createElement("div");
    const edit = document.createElement("button"), remove = document.createElement("button");
    remove.className = "danger";
    setIcon(edit, "pencil", "Edit observation");
    setIcon(remove, "trash", "Delete observation");
    edit.onclick = () => openDialog("edit", row);
    remove.onclick = () => openDialog("delete", row);
    const labels = document.createElement("div");
    labels.className = "labels";
    if (projects.value === ALL) labels.append(element("span", row.project));
    labels.append(element("strong", row.entity_name ?? "Project note"));
    header.append(labels, edit, remove);
    const time = document.createElement("time");
    time.dateTime = row.created_at;
    time.title = new Date(row.created_at).toLocaleString("en-GB");
    const stamp = document.createElement("div");
    stamp.className = "stamp";
    stamp.append(icon("clock"), time);
    card.append(header, element("p", row.content), stamp);
    $("list").append(card);
  }
  updateTimes();
  if (!rows.length) $("list").append(element("p", observations.length ? "No matching observations." : "No observations yet."));
  $("page").textContent = rows.length ? `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, rows.length)} of ${rows.length}` : "0 results";
  $("pages").replaceChildren();
  const numbers = [...new Set([1, page - 1, page, page + 1, pages])].filter(n => n >= 1 && n <= pages);
  let last = 0;
  for (const n of numbers) {
    if (n > last + 1) $("pages").append(element("span", "…"));
    const button = element("button", n);
    button.setAttribute("aria-label", `Page ${n}`);
    if (n === page) button.setAttribute("aria-current", "page");
    button.onclick = () => goTo(n);
    $("pages").append(button);
    last = n;
  }
  $("prev").disabled = page === 1;
  $("next").disabled = page === pages;
}

async function load(reset = false) {
  const ticket = ++revision;
  connection("loading", "Connecting");
  main.hidden = true;
  $("status").className = "";
  $("status").textContent = "Loading memory…";
  try {
    const all = await api("projects");
    if (ticket !== revision) return;
    const names = [...new Set([...all.projects, all.current])];
    const overview = projects.value === ALL;
    const project = overview || names.includes(projects.value) ? projects.value : all.current;
    const data = overview ? await api("readAll") : await api("read", { project });
    if (ticket !== revision) return;
    projects.replaceChildren(new Option("All", ALL), ...names.map(name => new Option(name, name)));
    projects.value = project;
    $("project-name").textContent = overview ? "All projects" : project;
    $("remove").disabled = overview || !all.projects.includes(project);
    $("search").placeholder = overview ? "Search projects, observations or entities" : "Search observations or entities";
    const filter = reset ? "" : entities.value;
    entities.replaceChildren(new Option("All entities", ""), new Option("Project notes", "project"));
    $("names").replaceChildren();
    const seen = new Set();
    for (const { name, entity_type } of data.entities) {
      if (seen.has(name)) continue;
      seen.add(name);
      entities.add(new Option(overview ? name : `${name} · ${entity_type}`, ":" + name));
      $("names").append(new Option(name, name));
    }
    entities.value = filter;
    if (entities.selectedIndex < 0) entities.selectedIndex = 0;
    observations = data.observations;
    $("summary").replaceChildren(
      stat("Projects", all.projects.length, "folder"),
      stat("Entities", data.entities.length, "nodes"),
      stat("Observations", observations.length + (data.hidden ?? 0), "note-icon"),
    );
    $("privacy").textContent = data.hidden ? `Hidden for privacy: ${data.hidden}` : "";
    if (reset) { page = 1; $("search").value = ""; }
    render();
    main.hidden = false;
    $("add").disabled = overview;
    $("add").title = overview ? "Select a project to add an observation" : "";
    $("status").textContent = "";
    connection("online", "Connected");
  } catch (e) {
    if (ticket !== revision) return;
    connection("error", "Unavailable");
    $("privacy").textContent = "";
    if (projects.options.length) {
      main.hidden = false;
      $("remove").disabled = $("add").disabled = true;
      observations = [];
      $("summary").textContent = "";
      $("project-name").textContent = projects.selectedOptions[0]?.text ?? "";
      entities.replaceChildren();
      render();
    }
    $("status").className = "alert";
    $("status").textContent = e.message;
  }
}
function openDialog(action, row) {
  const project = projects.value === ALL ? row?.project : projects.value;
  if (!project) return;
  pending = { action, project, entity: row?.entity_name, previous: row?.content };
  const deleting = action.startsWith("delete");
  $("heading").textContent = {add:"Add observation", edit:"Edit observation", delete:"Delete observation?", deleteProject:"Delete project?"}[action];
  $("details").textContent = action === "deleteProject"
    ? `Permanently delete all entities and observations in ${project}?`
    : row ? `${project} · ${row.entity_name ?? "Project note"}${deleting ? "\n" + row.content : ""}` : project;
  $("owner").hidden = action !== "add";
  $("entity").value = entities.value.startsWith(":") ? entities.value.slice(1) : "";
  $("verify").hidden = action !== "deleteProject";
  $("confirmation").value = "";
  $("confirmation").required = !$("verify").hidden;
  $("note").hidden = deleting;
  $("content").required = !deleting;
  $("content").value = row?.content ?? "";
  $("error").textContent = "";
  $("submit").textContent = deleting ? "Delete" : "Save";
  $("submit").className = deleting ? "danger" : "primary";
  dialog.showModal();
}
dialog.oncancel = event => { if ($("submit").disabled) event.preventDefault(); };
$("cancel").onclick = () => dialog.close();
document.querySelector("form").onsubmit = async event => {
  event.preventDefault();
  if ($("submit").disabled) return;
  $("submit").disabled = $("cancel").disabled = true;
  try {
    const { action, ...args } = pending;
    if (action === "add") args.entity = $("entity").value.trim() || null;
    if (action === "deleteProject") args.confirmation = $("confirmation").value;
    if (!action.startsWith("delete")) args.content = $("content").value;
    const { changed } = await api(action, args);
    if (!changed) throw new Error("Nothing changed. Check for duplicates or refresh the list.");
    dialog.close();
    await load(action === "add" || action === "deleteProject");
  } catch (e) {
    $("error").textContent = e.message;
  } finally {
    $("submit").disabled = $("cancel").disabled = false;
  }
};
$("add").onclick = () => openDialog("add");
$("remove").onclick = () => openDialog("deleteProject");
$("refresh").onclick = () => load();
projects.onchange = () => load(true);
$("search").oninput = entities.onchange = () => { page = 1; render(); };
$("prev").onclick = () => goTo(page - 1);
$("next").onclick = () => goTo(page + 1);
load();
