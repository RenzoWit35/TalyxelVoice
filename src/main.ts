import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Engine = "local" | "remote" | "openrouter";
type Polish = "off" | "clean" | "medium" | "format";
type FormatStyle = "text" | "note" | "list" | "timelog" | "prompt" | "custom";

interface Remote {
  url: string;
  api_key: string;
  model: string;
}

interface OpenRouter {
  api_key: string;
  stt_model: string;
  text_model: string;
}

/// Where the backend sends OpenRouter requests (settings::OPENROUTER_URL).
const OPENROUTER_URL = "https://openrouter.ai/api/v1";

interface Settings {
  hotkey: string;
  summary_hotkey: string;
  undo_hotkey: string;
  repaste_hotkey: string;
  transform_hotkey: string;
  transform: Transform;
  custom_transform: string;
  command_hotkey: string;
  polish: Polish;
  format_style: FormatStyle;
  custom_format: string;
  app_modes: AppMode[];
  text_model: { engine: Engine; local_model: string; remote: Remote };
  engine: Engine;
  local_model: string;
  gpu: boolean;
  remote: Remote;
  openrouter: OpenRouter;
  language: string;
  spoken_languages: string[];
  dictionary: string[];
  spoken_punctuation: boolean;
  snippets: Snippet[];
  microphone: string;
  restore_clipboard: boolean;
  autostart: boolean;
  keep_history: boolean;
  history_days: number;
  files: FileSettings;
}

type FileFormat = "md" | "txt" | "srt";

interface FileSettings {
  folders: string[];
  target: string;
  format: FileFormat;
  recursive: boolean;
  skip_existing: boolean;
}

interface FilesStatus {
  running: boolean;
  stopping: boolean;
  total: number;
  done: number;
  ok: number;
  failed: number;
  skipped: number;
  current: string;
  percent: number;
  eta_secs: number | null;
  target: string;
  log: { ok: boolean; text: string }[];
}

type Transform = "polish" | "list" | "translate" | "shorter" | "friendlier" | "formal" | "prompt" | "custom";

interface Note {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  created: number;
  updated: number;
}
type HotkeyField = "hotkey" | "summary_hotkey" | "undo_hotkey" | "repaste_hotkey" | "transform_hotkey" | "command_hotkey";

interface Snippet {
  trigger: string;
  text: string;
}

interface AppMode {
  exe: string;
  polish: Polish;
  format_style: FormatStyle;
}

interface ModelInfo {
  name: string;
  size_mb: number;
  note: string;
  downloaded: boolean;
}

interface HistoryEntry {
  text: string;
  raw: string;
  mode: string;
  app: string;
  engine: string;
  latency_ms: number;
  at: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let settings: Settings;
// Configured hotkeys another app already holds, so they're off.
let taken: string[] = [];
const downloading = new Map<string, number>();

function toast(message: string, error = false) {
  const el = $("toast");
  el.textContent = message;
  el.classList.toggle("error", error);
  el.classList.add("show");
  clearTimeout((el as any)._t);
  (el as any)._t = setTimeout(() => el.classList.remove("show"), error ? 4000 : 1400);
}

let saveTimer: number | undefined;
function save(immediate = false) {
  clearTimeout(saveTimer);
  const run = async () => {
    try {
      taken = await invoke<string[]>("save_settings", { settings });
      toast("Saved");
      renderBadge();
    } catch (e) {
      toast(String(e), true);
    }
  };
  if (immediate) run();
  else saveTimer = window.setTimeout(run, 500);
}

function splitList(value: string, sep: RegExp) {
  return value.split(sep).map((s) => s.trim()).filter(Boolean);
}

// --- tabs ---
document.querySelectorAll<HTMLButtonElement>(".nav").forEach((btn) =>
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab").forEach((t) =>
      t.classList.toggle("active", t.id === `tab-${btn.dataset.tab}`),
    );
  }),
);

// --- rendering ---
function renderBadge() {
  const label =
    settings.engine === "local"
      ? `On device · ${settings.local_model}`
      : settings.engine === "openrouter"
        ? `OpenRouter · ${settings.openrouter.stt_model || "no model"}`
        : `Server · ${settings.remote.model || "default"}`;
  $("engine-badge").textContent = label;
  $("hotkey-hint").textContent = settings.hotkey;
  $("summary-hint").textContent = settings.summary_hotkey || "(off)";
  $("undo-hint").textContent = settings.undo_hotkey || "(off)";
  $("transform-hint").textContent = settings.transform_hotkey || "(off)";
  $("command-hint").textContent = settings.command_hotkey || "(off)";
}

// Word-level diff (longest common subsequence) of the original against what
// went in, as <del>/<ins> runs: the "View diff" of a rewrite.
function renderDiff(from: string, to: string) {
  const a = from.split(/(\s+)/).filter(Boolean);
  const b = to.split(/(\s+)/).filter(Boolean);
  const n = a.length;
  const m = b.length;
  const frag = document.createDocumentFragment();
  if (n * m > 250_000) {
    // Too long for a quadratic diff; show it plainly.
    frag.append(from);
    return frag;
  }
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  const push = (tag: "del" | "ins" | null, text: string) => {
    if (!text) return;
    if (!tag) return frag.append(text);
    const el = document.createElement(tag);
    el.textContent = text;
    frag.append(el);
  };
  let del = "";
  let ins = "";
  const flush = () => {
    push("del", del);
    push("ins", ins);
    del = ins = "";
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      push(null, a[i]);
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      ins += b[j++];
    } else {
      del += a[i++];
    }
  }
  flush();
  return frag;
}

const POLISH_HINTS: Record<Polish, string> = {
  off: "Pastes exactly what whisper heard.",
  clean: "Removes filler words (uh, um, eh) and stutters like \"we should, we should\". Instant, no model needed.",
  medium:
    "Cleans up, then the text model fixes punctuation and keeps only your correction when you say \"Thursday, no wait, Friday\". Your words stay yours. Takes a few seconds; works best with the 3B model or a server.",
  format: "Cleans up, then the text model reshapes it in the style below. Takes a few seconds.",
};

const POLISH_LABELS: Record<Polish, string> = { off: "As spoken", clean: "Clean up", medium: "Medium", format: "Format" };
const FORMAT_LABELS: Record<FormatStyle, string> = {
  text: "Text",
  note: "Note",
  list: "List",
  timelog: "Time log",
  prompt: "Prompt",
  custom: "Your prompt",
};

function select<T extends string>(labels: Record<T, string>, value: T, onchange: (v: T) => void) {
  const el = document.createElement("select");
  for (const [v, label] of Object.entries(labels) as [T, string][]) el.add(new Option(label, v));
  el.value = value;
  el.onchange = () => onchange(el.value as T);
  return el;
}

function renderAppModes() {
  const known = new Set(history.map((h) => h.app).filter(Boolean));
  $("known-apps").replaceChildren(...[...known].sort().map((a) => new Option(a)));
  $("app-modes").replaceChildren(
    ...settings.app_modes.map((m, i) => {
      const li = document.createElement("li");
      const exe = document.createElement("input");
      exe.placeholder = "OUTLOOK.EXE";
      exe.setAttribute("list", "known-apps");
      exe.value = m.exe;
      exe.oninput = () => ((m.exe = exe.value.trim()), save());
      const style = select(FORMAT_LABELS, m.format_style, (v) => ((m.format_style = v), save(true)));
      style.hidden = m.polish !== "format";
      const polish = select(POLISH_LABELS, m.polish, (v) => {
        m.polish = v;
        style.hidden = v !== "format";
        save(true);
      });
      const remove = document.createElement("button");
      remove.className = "btn ghost";
      remove.textContent = "Remove";
      remove.onclick = () => {
        settings.app_modes.splice(i, 1);
        renderAppModes();
        save(true);
      };
      li.append(exe, polish, style, remove);
      if (!m.exe) queueMicrotask(() => exe.focus());
      return li;
    }),
  );
}

const FORMAT_STYLE_HINTS: Record<FormatStyle, string> = {
  text: "Paragraphs, with a list where you sum things up. Good for emails and messages.",
  note: "A short, businesslike note: names, numbers and agreements, without the chatter.",
  list: "Everything as bullets, with a heading if you say what the list is for.",
  timelog: "Time spent and subject first (only if you say the time), then what you did, in the past tense. For hour logs and tickets.",
  prompt: "Rough thoughts become a structured prompt for an AI assistant: goal, requirements, constraints. For ChatGPT, Claude, Cursor.",
  custom: "The text model does what you write below with every dictation. Applications set to Format · Your prompt use it too.",
};

function renderPolish() {
  document.querySelectorAll<HTMLInputElement>('input[name="polish"]').forEach((r) => {
    r.checked = r.value === settings.polish;
  });
  $("polish-hint").textContent = POLISH_HINTS[settings.polish];
  $("format-styles").hidden = settings.polish !== "format";
  document.querySelectorAll<HTMLInputElement>('input[name="format-style"]').forEach((r) => {
    r.checked = r.value === settings.format_style;
  });
  $("format-style-hint").textContent = FORMAT_STYLE_HINTS[settings.format_style];
  $("custom-format-field").hidden = settings.format_style !== "custom";
  $("custom-transform-field").hidden = settings.transform !== "custom";
  document.querySelectorAll<HTMLInputElement>('input[name="text-engine"]').forEach((r) => {
    r.checked = r.value === settings.text_model.engine;
  });
  $("text-local").hidden = settings.text_model.engine !== "local";
  $("text-remote").hidden = settings.text_model.engine !== "remote";
  $("text-openrouter").hidden = settings.text_model.engine !== "openrouter";
  if (settings.text_model.engine === "openrouter") loadOpenRouterModels(false);
}

function renderEngine() {
  document.querySelectorAll<HTMLInputElement>('input[name="engine"]').forEach((r) => {
    r.checked = r.value === settings.engine;
  });
  $("engine-local").hidden = settings.engine !== "local";
  $("engine-remote").hidden = settings.engine !== "remote";
  $("engine-openrouter").hidden = settings.engine !== "openrouter";
  if (settings.engine === "openrouter") loadOpenRouterModels(true);
}

/// Fills a model field's suggestions from OpenRouter's public model list,
/// once per kind. Offline it simply stays empty; any id can be typed.
const openRouterLoaded = new Set<boolean>();
function loadOpenRouterModels(transcription: boolean) {
  if (openRouterLoaded.has(transcription)) return;
  openRouterLoaded.add(transcription);
  invoke<string[]>("openrouter_models", { transcription })
    .then((ids) => $(transcription ? "or-stt-models" : "or-text-models").replaceChildren(...ids.map((id) => new Option(id))))
    .catch(() => openRouterLoaded.delete(transcription));
}

/// Runs a connection test and shows the outcome next to its button.
async function testConnection(statusId: string, command: string, remote: Remote) {
  const status = $(statusId);
  status.className = "status";
  status.textContent = "Testing…";
  try {
    status.textContent = await invoke<string>(command, { remote });
    status.classList.add("ok");
  } catch (e) {
    status.textContent = String(e);
    status.classList.add("bad");
  }
}

async function renderModels() {
  await Promise.all([renderModelList(false), renderModelList(true)]);
}

async function renderModelList(text: boolean) {
  const models = await invoke<ModelInfo[]>(text ? "list_text_models" : "list_models");
  const list = $(text ? "text-models" : "models");
  const current = () => (text ? settings.text_model.local_model : settings.local_model);
  list.replaceChildren(
    ...models.map((m) => {
      const li = document.createElement("li");
      li.className = "model" + (m.name === current() ? " selected" : "");
      const info = document.createElement("div");
      const size = m.size_mb >= 1000 ? `${(m.size_mb / 1000).toFixed(1)} GB` : `${m.size_mb} MB`;
      info.innerHTML = `<b>${m.name}<span class="muted small">${size}</span></b>`;
      if (m.note) {
        const note = document.createElement("span");
        note.className = "note muted small";
        note.textContent = m.note;
        info.append(note);
      }
      const action = document.createElement("button");
      action.className = "btn";
      const pct = downloading.get(m.name);
      if (pct !== undefined) {
        action.textContent = `${pct}%`;
        action.disabled = true;
      } else if (!m.downloaded) {
        action.textContent = "Download";
        action.onclick = () => download(m.name, text);
      } else if (m.name === current()) {
        action.textContent = "In use";
        action.disabled = true;
      } else {
        action.textContent = "Use";
        action.onclick = () => {
          if (text) settings.text_model.local_model = m.name;
          else settings.local_model = m.name;
          save(true);
          renderModels();
        };
      }
      li.append(info, action);
      return li;
    }),
  );
}

async function download(name: string, text: boolean) {
  downloading.set(name, 0);
  renderModels();
  try {
    await invoke("download_model", { name, text });
    toast(`${name} downloaded`);
    if (!text) {
      const current = (await invoke<ModelInfo[]>("list_models")).find((m) => m.name === settings.local_model);
      if (!current?.downloaded) {
        settings.local_model = name;
        save(true);
      }
    } else if (settings.text_model.local_model !== name) {
      settings.text_model.local_model = name;
      save(true);
    }
  } catch (e) {
    toast(`Download failed: ${e}`, true);
  } finally {
    downloading.delete(name);
    renderModels();
  }
}

function when(at: number) {
  const d = new Date(at * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

function copyButton(label: string, text: string) {
  const btn = document.createElement("button");
  btn.className = "btn ghost";
  btn.textContent = label;
  btn.onclick = async () => {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  };
  return btn;
}

function historyItem(h: HistoryEntry) {
  const li = document.createElement("li");
  const text = document.createElement("p");
  text.textContent = h.text;
  const meta = document.createElement("div");
  meta.className = "meta";
  const info = document.createElement("span");
  const mode = document.createElement("span");
  mode.className = "mode";
  mode.textContent = h.mode;
  info.append(
    [when(h.at), h.app || "unknown app", h.engine, `${(h.latency_ms / 1000).toFixed(1)}s`].join(" · ") + " · ",
    mode,
  );
  const actions = document.createElement("span");
  actions.className = "row";
  actions.append(copyButton("Copy", h.text));
  if (currentNote) {
    const toNote = document.createElement("button");
    toNote.className = "btn ghost";
    toNote.textContent = "To note";
    toNote.onclick = async () => {
      const note = await invoke<Note>("append_to_note", { id: currentNote!.id, text: h.text });
      noteUpdated(note);
      toast("Added to the note");
    };
    actions.append(toNote);
  }
  li.append(text);
  const changed = h.raw && h.raw !== h.text;
  if (changed) {
    const original = document.createElement("p");
    original.className = "original";
    original.hidden = true;
    let rendered = false;
    const toggle = document.createElement("button");
    toggle.className = "btn ghost";
    toggle.textContent = "Changes";
    toggle.onclick = () => {
      if (!rendered) {
        original.replaceChildren(renderDiff(h.raw, h.text));
        rendered = true;
      }
      original.hidden = !original.hidden;
      toggle.textContent = original.hidden ? "Changes" : "Hide changes";
    };
    actions.prepend(toggle, copyButton("Copy original", h.raw));
    li.append(original);
  }
  meta.append(info, actions);
  li.append(meta);
  return li;
}

let history: HistoryEntry[] = [];

function renderSnippets() {
  const list = $("snippets");
  list.replaceChildren(
    ...settings.snippets.map((s, i) => {
      const li = document.createElement("li");
      const trigger = document.createElement("label");
      trigger.className = "field";
      trigger.textContent = "When I say";
      const triggerInput = document.createElement("input");
      triggerInput.placeholder = "my signature";
      triggerInput.value = s.trigger;
      triggerInput.oninput = () => ((s.trigger = triggerInput.value), save());
      trigger.append(triggerInput);
      const remove = document.createElement("button");
      remove.className = "btn ghost";
      remove.textContent = "Remove";
      remove.onclick = () => {
        settings.snippets.splice(i, 1);
        renderSnippets();
        save(true);
      };
      const text = document.createElement("textarea");
      text.placeholder = "Kind regards,\nRenzo";
      text.value = s.text;
      text.oninput = () => ((s.text = text.value), save());
      li.append(trigger, remove, text);
      if (!s.trigger) queueMicrotask(() => triggerInput.focus());
      return li;
    }),
  );
}

function renderHistory() {
  const q = $<HTMLInputElement>("history-search").value.trim().toLowerCase();
  const items = q
    ? history.filter((h) => h.text.toLowerCase().includes(q) || h.raw.toLowerCase().includes(q) || h.app.toLowerCase().includes(q))
    : history;
  $("history").replaceChildren(...items.map(historyItem));
  $("history-empty").hidden = items.length > 0;
  $("history-empty").textContent = q
    ? "No dictation matches that."
    : "Nothing yet. Put your cursor in any text field and try the hotkey.";
  renderStats();
}

// Today's words and the average time per dictation, so local and server can be compared.
function renderStats() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const today = history.filter((h) => h.at * 1000 >= start.getTime());
  if (today.length === 0) {
    $("history-stats").textContent = "";
    return;
  }
  const words = today.reduce((n, h) => n + h.text.split(/\s+/).filter(Boolean).length, 0);
  const avg = today.reduce((n, h) => n + h.latency_ms, 0) / today.length / 1000;
  $("history-stats").textContent = `Today: ${today.length} dictation${today.length === 1 ? "" : "s"}, ${words} words, ${avg.toFixed(1)}s avg`;
}

// --- inputs ---
function bindInputs() {
  document.querySelectorAll<HTMLInputElement>('input[name="engine"]').forEach((r) =>
    r.addEventListener("change", () => {
      settings.engine = r.value as Engine;
      renderEngine();
      save(true);
    }),
  );

  const url = $<HTMLInputElement>("remote-url");
  const model = $<HTMLInputElement>("remote-model");
  const key = $<HTMLInputElement>("remote-key");
  url.value = settings.remote.url;
  model.value = settings.remote.model;
  key.value = settings.remote.api_key;
  url.oninput = () => ((settings.remote.url = url.value.trim()), save());
  model.oninput = () => ((settings.remote.model = model.value.trim()), save());
  key.oninput = () => ((settings.remote.api_key = key.value.trim()), save());

  $("remote-test").onclick = () => testConnection("remote-status", "test_remote", settings.remote);

  const language = $<HTMLSelectElement>("language");
  language.value = settings.language;
  language.onchange = () => ((settings.language = language.value), save(true));

  const spoken = $<HTMLInputElement>("spoken-languages");
  spoken.value = settings.spoken_languages.join(", ");
  spoken.oninput = () => ((settings.spoken_languages = splitList(spoken.value, /,/)), save());

  const dictionary = $<HTMLTextAreaElement>("dictionary");
  dictionary.value = settings.dictionary.join("\n");
  dictionary.oninput = () => ((settings.dictionary = splitList(dictionary.value, /\n/)), save());

  const punctuation = $<HTMLInputElement>("spoken-punctuation");
  punctuation.checked = settings.spoken_punctuation;
  punctuation.onchange = () => ((settings.spoken_punctuation = punctuation.checked), save(true));

  $("app-mode-add").onclick = () => {
    settings.app_modes.push({ exe: "", polish: "format", format_style: "text" });
    renderAppModes();
  };

  renderSnippets();
  $("snippet-add").onclick = () => {
    settings.snippets.push({ trigger: "", text: "" });
    renderSnippets();
  };

  const restore = $<HTMLInputElement>("restore-clipboard");
  restore.checked = settings.restore_clipboard;
  restore.onchange = () => ((settings.restore_clipboard = restore.checked), save(true));

  const gpu = $<HTMLInputElement>("gpu");
  gpu.checked = settings.gpu;
  gpu.onchange = () => ((settings.gpu = gpu.checked), save(true));
  invoke<string | null>("gpu_name").then(
    (name) => ($("gpu-name").textContent = name ? `· ${name}` : "· none found, so the CPU runs it"),
  );

  const autostart = $<HTMLInputElement>("autostart");
  autostart.checked = settings.autostart;
  autostart.onchange = () => ((settings.autostart = autostart.checked), save(true));

  const keep = $<HTMLInputElement>("keep-history");
  keep.checked = settings.keep_history;
  keep.onchange = () => ((settings.keep_history = keep.checked), save(true));
  const days = $<HTMLInputElement>("history-days");
  days.value = String(settings.history_days);
  days.oninput = () => {
    const n = Math.max(0, Math.floor(Number(days.value) || 0));
    settings.history_days = n;
    save();
  };
  $("history-search").oninput = () => renderHistory();
  $("history-clear").onclick = async () => {
    if (history.length === 0) return;
    if (!confirm(`Forget all ${history.length} dictations? This can't be undone.`)) return;
    await invoke("clear_history");
    history = [];
    renderHistory();
    toast("History cleared");
  };

  bindHotkey("hotkey", "hotkey");
  bindHotkey("summary-hotkey", "summary_hotkey");
  bindHotkey("undo-hotkey", "undo_hotkey");
  bindHotkey("repaste-hotkey", "repaste_hotkey");
  bindHotkey("transform-hotkey", "transform_hotkey");
  bindHotkey("command-hotkey", "command_hotkey");
  const transform = $<HTMLSelectElement>("transform");
  transform.value = settings.transform;
  transform.onchange = () => {
    settings.transform = transform.value as Transform;
    renderPolish();
    save(true);
  };
  for (const [id, field] of [["custom-transform", "custom_transform"], ["custom-format", "custom_format"]] as const) {
    const input = $<HTMLTextAreaElement>(id);
    input.value = settings[field];
    input.oninput = () => ((settings[field] = input.value), save());
  }

  document.querySelectorAll<HTMLInputElement>('input[name="polish"]').forEach((r) =>
    r.addEventListener("change", () => {
      settings.polish = r.value as Polish;
      renderPolish();
      save(true);
    }),
  );
  document.querySelectorAll<HTMLInputElement>('input[name="format-style"]').forEach((r) =>
    r.addEventListener("change", () => {
      settings.format_style = r.value as FormatStyle;
      renderPolish();
      save(true);
    }),
  );
  document.querySelectorAll<HTMLInputElement>('input[name="text-engine"]').forEach((r) =>
    r.addEventListener("change", () => {
      settings.text_model.engine = r.value as Engine;
      renderPolish();
      save(true);
    }),
  );
  const textRemote = settings.text_model.remote;
  for (const [id, field] of [["text-url", "url"], ["text-model", "model"], ["text-key", "api_key"]] as const) {
    const input = $<HTMLInputElement>(id);
    input.value = textRemote[field];
    input.oninput = () => ((textRemote[field] = input.value.trim()), save());
  }
  $("text-test").onclick = () => testConnection("text-status", "test_text_remote", textRemote);

  // One OpenRouter key, shown in both tabs.
  const or = settings.openrouter;
  const keys = [...document.querySelectorAll<HTMLInputElement>(".or-key")];
  for (const key of keys) {
    key.value = or.api_key;
    key.oninput = () => {
      or.api_key = key.value.trim();
      for (const other of keys) if (other !== key) other.value = key.value;
      save();
    };
  }
  for (const [id, field] of [["or-stt-model", "stt_model"], ["or-text-model", "text_model"]] as const) {
    const input = $<HTMLInputElement>(id);
    input.value = or[field];
    input.oninput = () => ((or[field] = input.value.trim()), save());
  }
  const endpoint = (model: string): Remote => ({ url: OPENROUTER_URL, api_key: or.api_key, model });
  $("or-stt-test").onclick = () => testConnection("or-stt-status", "test_remote", endpoint(or.stt_model));
  $("or-text-test").onclick = () => testConnection("or-text-status", "test_text_remote", endpoint(or.text_model));
}

function bindHotkey(id: string, key: HotkeyField) {
  const hotkey = $<HTMLInputElement>(id);
  const show = () =>
    (hotkey.value = !settings[key]
      ? "(off)"
      : taken.includes(settings[key])
        ? `${settings[key]} (used by another app, so off)`
        : settings[key]);
  show();
  hotkey.addEventListener("keydown", (e) => {
    e.preventDefault();
    if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      if (key === "hotkey") {
        toast("The dictation hotkey can't be turned off", true);
        return;
      }
      const previous = settings[key];
      settings[key] = "";
      show();
      invoke<string[]>("save_settings", { settings })
        .then((t) => ((taken = t), toast("Hotkey turned off"), renderBadge()))
        .catch((err) => ((settings[key] = previous), show(), toast(String(err), true)));
      return;
    }
    const parts = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    if (e.metaKey) parts.push("Super");
    if (parts.length === 0) {
      toast("Use at least one modifier (Ctrl, Alt, Shift or Win)", true);
      return;
    }
    parts.push(e.code.replace(/^Key/, "").replace(/^Digit/, ""));
    const combo = parts.join("+");
    const previous = settings[key];
    settings[key] = combo;
    show();
    invoke<string[]>("save_settings", { settings })
      .then((t) => ((taken = t), show(), toast(`Hotkey set to ${combo}`), renderBadge()))
      .catch((err) => {
        settings[key] = previous;
        show();
        toast(String(err), true);
      });
  });
}

type UpdateStatus =
  | { state: "idle" | "checking" | "uptodate" }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string; notes: string }
  | { state: "error"; message: string };

function renderUpdate(s: UpdateStatus) {
  const status = $("update-status");
  status.className = "status";
  const ready = s.state === "ready";
  $("update-install").hidden = !ready;
  $<HTMLButtonElement>("update-check").disabled = s.state === "checking" || s.state === "downloading";
  $("update-banner").hidden = !ready;
  switch (s.state) {
    case "idle":
      status.textContent = "";
      break;
    case "checking":
      status.textContent = "Checking…";
      break;
    case "uptodate":
      status.textContent = "You're up to date";
      status.classList.add("ok");
      break;
    case "downloading":
      status.textContent = `Downloading ${s.version}… ${s.percent}%`;
      break;
    case "ready":
      status.textContent = `${s.version} is ready`;
      status.classList.add("ok");
      $("update-banner-text").textContent = `TalyxelVoice ${s.version} is downloaded and ready to install.`;
      break;
    case "error":
      status.textContent = `Couldn't check for updates: ${s.message}`;
      status.classList.add("bad");
      break;
  }
}

async function initUpdates() {
  $("app-version").textContent = `v${await invoke<string>("app_version")}`;
  renderUpdate(await invoke<UpdateStatus>("get_update_status"));
  await listen<UpdateStatus>("update-status", (e) => renderUpdate(e.payload));
  $("update-check").onclick = () => invoke("check_for_updates");
  const install = () => invoke("install_update").catch((e) => toast(String(e), true));
  $("update-install").onclick = install;
  $("update-banner-install").onclick = install;
}

async function loadMicrophones() {
  const select = $<HTMLSelectElement>("microphone");
  const mics = await invoke<string[]>("list_microphones");
  for (const name of mics) select.add(new Option(name, name));
  select.value = settings.microphone;
  select.onchange = () => ((settings.microphone = select.value), save(true));
}

// --- notes ---
let notes: Note[] = [];
let currentNote: Note | null = null;
let captureId: number | null = null;
let noteUndo: string | null = null;
let noteSaveTimer: number | undefined;

function noteTitle(n: Note) {
  if (n.title.trim()) return n.title.trim();
  const line = n.body.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const words = line.split(/\s+/).filter(Boolean);
  return words.length ? words.slice(0, 8).join(" ") + (words.length > 8 ? "…" : "") : "Untitled";
}

function sortedNotes() {
  const q = $<HTMLInputElement>("notes-search").value.trim().toLowerCase();
  return notes
    .filter((n) => !q || n.title.toLowerCase().includes(q) || n.body.toLowerCase().includes(q))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);
}

function renderNotesList() {
  const items = sortedNotes();
  $("notes").replaceChildren(
    ...items.map((n) => {
      const li = document.createElement("li");
      li.className = currentNote?.id === n.id ? "active" : "";
      const title = document.createElement("b");
      title.textContent = noteTitle(n);
      if (n.pinned) title.classList.add("pinned");
      const sub = document.createElement("span");
      const preview = n.body.replace(/\s+/g, " ").trim();
      sub.textContent = [when(n.updated), preview.slice(0, 60)].filter(Boolean).join(" · ");
      li.append(title, sub);
      li.onclick = () => openNote(n);
      return li;
    }),
  );
  $("notes-empty").hidden = items.length > 0;
}

function renderNoteEditor() {
  const editor = $("note-editor");
  $("note-none").hidden = currentNote !== null;
  editor.hidden = currentNote === null;
  if (!currentNote) return;
  const title = $<HTMLInputElement>("note-title");
  const body = $<HTMLTextAreaElement>("note-body");
  if (title.value !== currentNote.title) title.value = currentNote.title;
  if (body.value !== currentNote.body) body.value = currentNote.body;
  $("note-pin").textContent = currentNote.pinned ? "Unpin" : "Pin";
  const capture = $("note-capture");
  const on = captureId === currentNote.id;
  capture.classList.toggle("on", on);
  capture.textContent = on ? "Dictating here" : "Dictate here";
  $("note-undo").hidden = noteUndo === null;
  const words = currentNote.body.split(/\s+/).filter(Boolean).length;
  $("note-meta").textContent = `${words} word${words === 1 ? "" : "s"} · edited ${when(currentNote.updated)}`;
}

function openNote(n: Note) {
  if (currentNote?.id !== n.id) noteUndo = null;
  currentNote = n;
  renderNotesList();
  renderNoteEditor();
  renderHistory();
}

function noteUpdated(note: Note) {
  const i = notes.findIndex((n) => n.id === note.id);
  if (i >= 0) notes[i] = note;
  else notes.push(note);
  if (currentNote?.id === note.id) {
    currentNote = note;
    const body = $<HTMLTextAreaElement>("note-body");
    const atEnd = body.selectionStart === body.value.length;
    renderNoteEditor();
    if (atEnd) body.scrollTop = body.scrollHeight;
  }
  renderNotesList();
}

function saveCurrentNote(immediate = false) {
  const note = currentNote;
  if (!note) return;
  clearTimeout(noteSaveTimer);
  const run = async () => {
    try {
      const saved = await invoke<Note>("save_note", { note });
      // Keep what the user typed meanwhile; only the server-side fields change.
      note.id = saved.id;
      note.created = saved.created;
      note.updated = saved.updated;
      if (!notes.includes(note)) notes.push(note);
      renderNotesList();
      renderNoteEditor();
    } catch (e) {
      toast(String(e), true);
    }
  };
  if (immediate) run();
  else noteSaveTimer = window.setTimeout(run, 400);
}

async function initNotes() {
  notes = await invoke<Note[]>("list_notes");
  captureId = await invoke<number | null>("get_capture");
  renderNotesList();
  renderNoteEditor();

  $("notes-search").oninput = () => renderNotesList();
  $("note-new").onclick = () => {
    const now = Math.floor(Date.now() / 1000);
    const note: Note = { id: 0, title: "", body: "", pinned: false, created: now, updated: now };
    notes.push(note);
    openNote(note);
    saveCurrentNote(true);
    $("note-body").focus();
  };
  const title = $<HTMLInputElement>("note-title");
  const body = $<HTMLTextAreaElement>("note-body");
  title.oninput = () => {
    if (!currentNote) return;
    currentNote.title = title.value;
    saveCurrentNote();
  };
  body.oninput = () => {
    if (!currentNote) return;
    currentNote.body = body.value;
    noteUndo = null;
    $("note-undo").hidden = true;
    saveCurrentNote();
  };
  $("note-pin").onclick = () => {
    if (!currentNote) return;
    currentNote.pinned = !currentNote.pinned;
    saveCurrentNote(true);
  };
  $("note-copy").onclick = async () => {
    if (!currentNote) return;
    await navigator.clipboard.writeText(currentNote.body);
    toast("Copied");
  };
  $("note-delete").onclick = async () => {
    if (!currentNote) return;
    if (currentNote.body.trim() && !confirm("Delete this note?")) return;
    await invoke("delete_note", { id: currentNote.id });
    notes = notes.filter((n) => n.id !== currentNote!.id);
    if (captureId === currentNote.id) captureId = null;
    currentNote = null;
    renderNotesList();
    renderNoteEditor();
    renderHistory();
  };
  $("note-capture").onclick = async () => {
    if (!currentNote) return;
    captureId = captureId === currentNote.id ? null : currentNote.id;
    await invoke("set_capture", { id: captureId });
    renderNoteEditor();
    toast(captureId ? "Dictations now go into this note" : "Dictations paste where your cursor is again");
  };
  const transform = $<HTMLSelectElement>("note-transform");
  const apply = $<HTMLButtonElement>("note-apply");
  apply.onclick = async () => {
    if (!currentNote || !currentNote.body.trim()) return;
    apply.disabled = true;
    apply.textContent = "Working…";
    try {
      const before = currentNote.body;
      const after = await invoke<string>("rewrite", { text: before, transform: transform.value });
      noteUndo = before;
      currentNote.body = after;
      renderNoteEditor();
      saveCurrentNote(true);
    } catch (e) {
      toast(String(e), true);
    } finally {
      apply.disabled = false;
      apply.textContent = "Apply";
    }
  };
  $("note-undo").onclick = () => {
    if (!currentNote || noteUndo === null) return;
    currentNote.body = noteUndo;
    noteUndo = null;
    renderNoteEditor();
    saveCurrentNote(true);
  };
  await listen<Note>("note-updated", (e) => noteUpdated(e.payload));
}

// --- files ---
const FORMAT_NOTES: Record<FileFormat, string> = {
  md: "A heading with the date, length and language, then the text in paragraphs.",
  txt: "Just the text, in paragraphs.",
  srt: "Subtitles with a time range per sentence.",
};

function seconds(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

function renderFileSettings() {
  const f = settings.files;
  const list = $("files-folders");
  list.replaceChildren(
    ...f.folders.map((folder, i) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = folder;
      name.title = folder;
      const remove = document.createElement("button");
      remove.className = "btn ghost";
      remove.textContent = "Remove";
      remove.disabled = filesRunning;
      remove.addEventListener("click", () => {
        f.folders.splice(i, 1);
        renderFileSettings();
        save();
      });
      li.append(name, remove);
      return li;
    }),
  );
  $("files-folders-empty").hidden = f.folders.length > 0;
  $<HTMLInputElement>("files-target").value = f.target;
  $<HTMLInputElement>("files-recursive").checked = f.recursive;
  $<HTMLInputElement>("files-skip").checked = f.skip_existing;
  document.querySelectorAll<HTMLInputElement>('input[name="files-format"]').forEach((r) => {
    r.checked = r.value === f.format;
  });
  $("files-format-note").textContent = FORMAT_NOTES[f.format];
  const gpu = settings.gpu ? "on the graphics card when there is one" : "on the CPU";
  $("files-engine").textContent =
    `Uses the local model ${settings.local_model} (${gpu}) with your language and dictionary; ` +
    "change them under Engine and Language & words.";
}

let filesRunning = false;
let filesTarget = "";

function renderFilesStatus(s: FilesStatus) {
  filesRunning = s.running;
  filesTarget = s.target;
  $("files-start").hidden = s.running;
  $("files-stop").hidden = !s.running;
  $<HTMLButtonElement>("files-stop").disabled = s.stopping;
  $("files-open").hidden = s.running || !s.target;
  document
    .querySelectorAll<HTMLButtonElement | HTMLInputElement>("#tab-files .card button, #tab-files .card input")
    .forEach((el) => (el.disabled = s.running));
  $("files-progress").hidden = s.total === 0;
  const bar = $<HTMLProgressElement>("files-bar");
  bar.max = Math.max(1, s.total);
  bar.value = s.done + (s.running ? s.percent / 100 : 0);
  let line: string;
  if (s.stopping) {
    line = "Stopping…";
  } else if (s.running) {
    line = `${s.done + 1} of ${s.total}: ${s.current || "…"} (${s.percent}%)`;
    if (s.eta_secs != null) line += ` · about ${seconds(s.eta_secs)} left`;
  } else {
    line = `${s.ok} transcribed, ${s.failed} failed, ${s.skipped} skipped`;
  }
  $("files-status").textContent = line;
  $("files-log").replaceChildren(
    ...s.log
      .slice()
      .reverse()
      .map((l) => {
        const li = document.createElement("li");
        li.textContent = l.text;
        li.classList.toggle("bad", !l.ok);
        return li;
      }),
  );
}

async function initFiles() {
  const f = () => settings.files;
  $("files-add").addEventListener("click", async () => {
    const folder = await invoke<string | null>("pick_folder", { title: "Folder with recordings" });
    if (folder && !f().folders.includes(folder)) {
      f().folders.push(folder);
      renderFileSettings();
      save();
    }
  });
  $("files-target-pick").addEventListener("click", async () => {
    const folder = await invoke<string | null>("pick_folder", { title: "Save transcripts in" });
    if (folder) {
      f().target = folder;
      renderFileSettings();
      save();
    }
  });
  $<HTMLInputElement>("files-recursive").addEventListener("change", (e) => {
    f().recursive = (e.target as HTMLInputElement).checked;
    save();
  });
  $<HTMLInputElement>("files-skip").addEventListener("change", (e) => {
    f().skip_existing = (e.target as HTMLInputElement).checked;
    save();
  });
  document.querySelectorAll<HTMLInputElement>('input[name="files-format"]').forEach((r) =>
    r.addEventListener("change", () => {
      f().format = r.value as FileFormat;
      renderFileSettings();
      save();
    }),
  );
  $("files-start").addEventListener("click", async () => {
    try {
      // The batch reads the saved settings, so save now rather than in 500 ms.
      clearTimeout(saveTimer);
      taken = await invoke<string[]>("save_settings", { settings });
      await invoke("start_files");
    } catch (e) {
      toast(String(e), true);
    }
  });
  $("files-stop").addEventListener("click", () => invoke("stop_files"));
  $("files-open").addEventListener("click", () =>
    invoke("open_folder", { path: filesTarget || f().target }).catch((e) => toast(String(e), true)),
  );
  // The model, GPU switch and settings can change on other tabs.
  document.querySelector<HTMLButtonElement>('.nav[data-tab="files"]')!.addEventListener("click", renderFileSettings);

  renderFilesStatus(await invoke<FilesStatus>("files_status"));
  renderFileSettings();
  await listen<FilesStatus>("files-progress", (e) => renderFilesStatus(e.payload));
}

async function init() {
  settings = await invoke<Settings>("get_settings");
  taken = await invoke<string[]>("taken_hotkeys");
  if (taken.length) {
    toast(`Another app already uses ${taken.join(" and ")}, so that hotkey is off. Pick a different key.`, true);
  }
  renderBadge();
  renderEngine();
  renderPolish();
  bindInputs();
  await Promise.all([renderModels(), loadMicrophones(), initUpdates()]);

  history = await invoke<HistoryEntry[]>("get_history");
  renderHistory();
  renderAppModes();
  await listen<HistoryEntry>("history-added", (e) => {
    history.unshift(e.payload);
    renderHistory();
    renderAppModes();
  });
  await initNotes();
  await initFiles();
  await listen<Settings>("settings-changed", (e) => {
    settings = e.payload;
    $<HTMLSelectElement>("language").value = settings.language;
    renderBadge();
  });
  await listen<{ name: string; downloaded: number; total: number }>("model-progress", (e) => {
    const { name, downloaded, total } = e.payload;
    downloading.set(name, total ? Math.floor((downloaded / total) * 100) : 0);
    renderModels();
  });
}

init().catch((e) => toast(String(e), true));
