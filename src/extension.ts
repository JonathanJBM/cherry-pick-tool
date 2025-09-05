import * as vscode from "vscode";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(exec);
const out = vscode.window.createOutputChannel("Git Cherry-Pick");

/* ------------------------------- Logging ---------------------------------- */

function logOutput(message: string) {
  const ts = new Date().toISOString();
  out.appendLine(`[${ts}] ${message}`);
}
function fmtCmdForLog(cmd: string, cwd: string) {
  return `$ (${cwd}) ${cmd}`;
}
async function appendLogToWebview(webview: vscode.Webview | undefined, text: string) {
  logOutput(text); // siempre a la consola integrada
  if (webview) {
    try { await webview.postMessage({ type: "appendLog", text }); } catch {}
  }
}

/* ----------------------------- Git resolution ----------------------------- */
async function resolveGitPath(): Promise<string> {
  try {
    const gitExt = vscode.extensions.getExtension<any>("vscode.git");
    if (gitExt) {
      const api = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate(), gitExt.exports.getAPI(1));
      const p: string | undefined = api?.git?.path;
      if (p) return p;
    }
  } catch {}
  return "git";
}

let _gitPathCache: string | null = null;

/**
 * Ejecuta git con logs detallados (cmd, cwd, duración, stdout/stderr).
 * NO añade los overrides GPG: pásalos en args si quieres firmar.
 */
async function runGit(args: string[], cwd: string, webview?: vscode.Webview) {
  if (!_gitPathCache) _gitPathCache = await resolveGitPath();
  const full = ["--no-pager", ...args]; // compatible con Git 2.34.x
  const gitBin = _gitPathCache!;
  const needQuote = /[\s"]/.test(gitBin);
  const gitCmd = needQuote ? `"${gitBin.replace(/"/g, '\\"')}"` : gitBin;
  const cmd = `${gitCmd} ${full.map(escapeArg).join(" ")}`;

  const start = Date.now();
  const header = fmtCmdForLog(cmd, cwd);
  await appendLogToWebview(webview, header);

  try {
    const res = await pexec(cmd, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env },
      shell: process.platform === "win32" ? undefined : (process.env.SHELL || "/bin/zsh"),
    });
    const ms = Date.now() - start;
    if (res.stdout?.trim()) await appendLogToWebview(webview, `STDOUT:\n${res.stdout.trim()}`);
    if (res.stderr?.trim()) await appendLogToWebview(webview, `STDERR:\n${res.stderr.trim()}`);
    await appendLogToWebview(webview, `✔ DONE in ${ms}ms\n`);
    return res;
  } catch (e: any) {
    const ms = Date.now() - start;
    const stdout = (e?.stdout ?? "").toString().trim();
    const stderr = (e?.stderr ?? "").toString().trim();
    if (stdout) await appendLogToWebview(webview, `STDOUT:\n${stdout}`);
    if (stderr) await appendLogToWebview(webview, `STDERR:\n${stderr}`);
    await appendLogToWebview(webview, `✖ FAILED in ${ms}ms\n`);
    throw e;
  }
}

function escapeArg(a: string) {
  return /[^\w@%+=:,./-]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

/* ------------------------------ Repo helpers ------------------------------ */

async function pickRepoRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return undefined;
  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");

  const candidates: { label: string; full: string }[] = [];
  for (const f of folders) {
    let dir = f.uri.fsPath;
    while (true) {
      try {
        const stat = await fs.stat(pathMod.join(dir, ".git"));
        if (stat && (stat.isDirectory() || stat.isFile())) { candidates.push({ label: dir, full: dir }); break; }
      } catch {}
      const parent = pathMod.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }
  if (!candidates.length) return undefined;
  if (candidates.length === 1) return candidates[0].full;
  const picked = await vscode.window.showQuickPick(candidates, { placeHolder: "Selecciona el repo para ejecutar git" });
  return picked?.full;
}

async function findGitRoot(): Promise<string | undefined> {
  const picked = await pickRepoRoot();
  if (picked) return picked;

  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return undefined;
  let dir = folders[0].uri.fsPath;

  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");

  while (true) {
    try {
      const stat = await fs.stat(pathMod.join(dir, ".git"));
      if (stat && (stat.isDirectory() || stat.isFile())) return dir;
    } catch {}
    const parent = pathMod.dirname(dir);
    if (!parent || parent === dir) return undefined;
    dir = parent;
  }
}

/* --------------------------- Commits & URL helpers ------------------------ */

async function getOriginUrl(repoRoot: string, webview?: vscode.Webview): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(["config", "--get", "remote.origin.url"], repoRoot, webview);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function buildRemoteCommitUrl(repoRoot: string, sha: string, webview?: vscode.Webview): Promise<string | undefined> {
  const origin = await getOriginUrl(repoRoot, webview);
  if (!origin) return undefined;
  let url = origin.replace(/\.git$/, "");

  try {
    if (url.startsWith("git@github.com:")) {
      const p = url.substring("git@github.com:".length);
      return `https://github.com/${p}/commit/${sha}`;
    }
    if (url.includes("github.com/")) return `${url}/commit/${sha}`;

    if (url.startsWith("git@gitlab.com:")) {
      const p = url.substring("git@gitlab.com:".length);
      return `https://gitlab.com/${p}/-/commit/${sha}`;
    }
    if (url.includes("gitlab.com/")) return `${url}/-/commit/${sha}`;

    if (url.includes("dev.azure.com/") && url.includes("/_git/"))
      return `${url}/commit/${sha}`;
  } catch {}
  return undefined;
}

async function getDefaultRemote(repoRoot: string, webview?: vscode.Webview): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(["remote"], repoRoot, webview);
    const remotes = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!remotes.length) return undefined;
    if (remotes.includes("origin")) return "origin";
    return remotes[0];
  } catch {
    return undefined;
  }
}

async function getBranches(repoRoot: string, includeRemotes: boolean, webview?: vscode.Webview): Promise<Array<{ name: string, type: 'local' | 'remote' }>> {
  const outArr: Array<{ name: string, type: 'local' | 'remote' }> = [];
  // local
  try {
    const { stdout } = await runGit(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"], repoRoot, webview);
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) outArr.push({ name: line.trim(), type: 'local' });
  } catch {}
  // remotas
  if (includeRemotes) {
    try {
      const { stdout } = await runGit(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes"], repoRoot, webview);
      for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        if (/\/HEAD$/.test(line)) continue; // omite origin/HEAD
        outArr.push({ name: line.trim(), type: 'remote' });
      }
    } catch {}
  }
  return outArr;
}

async function getCommits(repoRoot: string, limit: number, ref?: string, webview?: vscode.Webview): Promise<Array<{ sha: string, short: string, date: string, author: string, subject: string }>> {
  const fmt = "%H%x09%h%x09%ad%x09%an%x09%s";
  const args = ["log", "--date=iso-strict", `--pretty=format:${fmt}`, "-n", String(limit)];
  if (ref && ref.trim()) args.push(ref.trim());
  const { stdout } = await runGit(args, repoRoot, webview);
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  return lines.map(l => {
    const [sha, short, date, author, subject] = l.split("\t");
    return { sha, short, date, author, subject };
  });
}

/* -------------- Signature trace (después de cada commit HEAD) ------------- */

async function traceHeadSignature(repoRoot: string, webview?: vscode.Webview) {
  // Vista detallada con el bloque GPG/SSH
  const sig = await runGit(["log", "-1", "--show-signature"], repoRoot, webview);
  await appendLogToWebview(webview, `--- HEAD signature (block) ---\n${sig.stdout.trim()}\n-------------------------------`);
  // Vista compacta de estado: %G? (G=Good, N=None), %GS (type), %GK (key)
  const compact = await runGit(["log", "-1", "--pretty=format:%h %G? %GS %GK %ae %s"], repoRoot, webview);
  await appendLogToWebview(webview, `HEAD signature (compact): ${compact.stdout.trim()}\n`);
}

/* -------------------------------- Utilities ------------------------------- */

async function branchExists(repoRoot: string, branch: string, webview?: vscode.Webview): Promise<boolean> {
  try {
    await runGit(["rev-parse", "--verify", branch], repoRoot, webview);
    return true;
  } catch { return false; }
}

function slugify(s: string) {
  return (s ?? "").toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").slice(0, 40) || "pick";
}

function sanitizeBranchName(name: string) {
  let s = name.trim()
    .replace(/\s+/g, "-")
    .replace(/^[\/.]+|[\/.]+$/g, "")
    .replace(/[^A-Za-z0-9._\-\/]/g, "-")
    .replace(/\/{2,}/g, "/");
  if (!s) s = "pick";
  return s.slice(0, 80);
}

/* ------------------------------- GPG config ------------------------------- */

type GpgCfg = { enable: boolean; program: string; keyId: string };

function getGpgCfg(): GpgCfg {
  const cfg = vscode.workspace.getConfiguration();
  return {
    enable: cfg.get<boolean>("gitCherryPick.gpg.enable", true),
    program: (cfg.get<string>("gitCherryPick.gpg.program", "gpg") || "gpg").trim(),
    keyId: (cfg.get<string>("gitCherryPick.gpg.keyId", "") || "").trim(),
  };
}

function getGpgOverrides(): string[] {
  const g = getGpgCfg();
  if (!g.enable) return [];
  const arr = ["-c", "gpg.format=openpgp", "-c", `gpg.program=${g.program}`];
  if (g.keyId) arr.push("-c", `user.signingkey=${g.keyId}`);
  return arr;
}

/* ----------------------------- Extension config --------------------------- */

function getConfig() {
  const cfg = vscode.workspace.getConfiguration();
  const prefixes = cfg.get<string[]>("gitCherryPick.branchPrefixes", ["cherry", "hotfix", "backport"]);
  const allowEmpty = cfg.get<boolean>("gitCherryPick.allowEmptyCommit", false);
  const logLimit = cfg.get<number>("gitCherryPick.logLimit", 50);
  const includeRemoteBranches = cfg.get<boolean>("gitCherryPick.includeRemoteBranches", true);
  const gpg = getGpgCfg();
  return { prefixes, allowEmpty, logLimit, includeRemoteBranches, gpg };
}

function getNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i++) nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  return nonce;
}

/* ---------------------------------- HTML ---------------------------------- */

function makeHtml(csp: string) {
  const nonce = getNonce();
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} https: data:; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Git Cherry-Pick</title>
<style>
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-foreground);
    --bd: var(--vscode-editorGroup-border);
    --in-bg: var(--vscode-input-background);
    --in-fg: var(--vscode-input-foreground);
    --in-bd: var(--vscode-input-border);
  }
  html, body { height:100%; }
  body {
    margin:0; padding:0;
    font-family: var(--vscode-font-family);
    color: var(--fg); background: var(--bg);
  }

  .layout { min-height: 100vh; display: flex; flex-direction: column; }
  .topbar, .bottombar {
    position: sticky; z-index: 3; background: var(--bg);
    backdrop-filter: saturate(180%) blur(6px);
  }
  .topbar {
    top: 0; padding: 8px 12px; border-bottom: 1px solid var(--bd);
    display:flex; gap:12px; align-items:center; justify-content:flex-start;
  }
  .content { flex: 1; overflow: auto; padding: 8px 12px; }

  .bottombar {
    bottom: 0; padding: 8px 12px 25px;
    border-top: 1px solid var(--bd);
    display:flex; flex-direction: column; gap:10px;
  }
  .bottom-row { display:flex; gap:12px; align-items:flex-end; flex-wrap: wrap; }
  .field { display:flex; flex-direction:column; gap:4px; }
  .field.min240 { min-width:240px; }
  .field.min180 { min-width:180px; }
  .field.flex1 { flex:1; min-width:260px; }

  .row { display:flex; gap:8px; align-items:center; }
  label { font-size:.9em; opacity:.9; display:block; }
  input, select {
    padding:6px 8px; background: var(--in-bg); color: var(--in-fg);
    border: 1px solid var(--in-bd);
  }
  input { flex:1; }
  button { padding:6px 10px; }

  table { width:100%; border-collapse: collapse; }
  th, td { border-bottom: 1px solid var(--bd); padding:6px 8px; text-align:left; }
  th { position: sticky; top: 0; background: var(--bg); z-index: 2; }
  tr { cursor: pointer; }
  tr.selected { background: rgba(125,125,125,0.15); }
  .sha { font-family: monospace; white-space: nowrap; }
  .subj { overflow:hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40vw; }
  .meta { opacity:.8; white-space: nowrap; }
  .hint{ opacity:.7; font-size:.9em; margin-left:8px; }
  .console {
    margin: 0;
    background: #0000;
    border: 1px solid var(--bd);
    padding: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    font-size: 12px;
    line-height: 1.4;
    white-space: pre-wrap;
    max-height: 160px;
    overflow: auto;
  }
  .console-title { font-weight: 600; margin: 8px 0 4px 0; opacity:.85;}
  .hidden { display:none; }
</style>
</head>
<body>
  <div class="layout">

    <div class="topbar">
      <button id="reload">Recargar commits</button>
      <div class="row" style="gap:6px;">
        <label for="branchSel" style="margin:0;">Rama (listar):</label>
        <select id="branchSel"></select>
      </div>
      <button id="toggleLog">Mostrar log</button>
      <span id="count" class="hint"></span>
    </div>

    <div class="content">
      <table id="tbl">
        <thead>
          <tr>
            <th style="width:28px;"><input type="checkbox" id="hdrChk"></th>
            <th>SHA</th>
            <th>Descripción</th>
            <th>Autor</th>
            <th>Fecha-Hora</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    </div>

    <div class="bottombar">
      <div class="bottom-row">
        <div class="field min240">
          <label for="originSel">Origen (base de la nueva rama / flujo):</label>
          <select id="originSel"></select>
        </div>
        <div class="field min180">
          <label for="prefix">Prefijo:</label>
          <select id="prefix"></select>
        </div>
        <div class="field flex1">
          <label for="branchName">Nombre de la rama nueva:</label>
          <input id="branchName" type="text" placeholder="deja vacío para generar automáticamente" />
        </div>
      </div>

      <div class="bottom-row" style="justify-content:flex-end;">
        <div class="row" style="gap:8px;">
          <button id="pickOnly">Cherry Pick</button>
          <button id="pick">Cherry Pick &amp; Push</button>
          <button id="pickContinue" class="hidden">Cherry-Pick Continue</button>
        </div>
      </div>

      <div id="logWrap" class="hidden">
        <div class="console-title">Log de ejecución</div>
        <pre id="rlog" class="console"></pre>
      </div>
    </div>

  </div>

  <script nonce="${nonce}">
    console.log("[cherry-pick] webview script running");
    const vscode = acquireVsCodeApi();
    const prefixSel = document.getElementById('prefix');
    const branchSel = document.getElementById('branchSel');
    const originSel = document.getElementById('originSel');
    const branchName = document.getElementById('branchName');
    const tbl = document.getElementById('tbl');
    const tbody = tbl.querySelector('tbody');
    const hdrChk = document.getElementById('hdrChk');
    const count = document.getElementById('count');
    const rlog = document.getElementById('rlog');
    const btnPickContinue = document.getElementById('pickContinue');
    const btnToggleLog = document.getElementById('toggleLog');
    const logWrap = document.getElementById('logWrap');
    const selected = new Set();
    let DEFAULT_REMOTE = "origin";

    // GPG preview flags (inyectados desde la extensión)
    let GPG_ENABLE = true;
    let GPG_PROGRAM = "gpg";
    let GPG_KEYID = "";

    function appendLog(text) {
      if (!text) return;
      rlog.textContent += (rlog.textContent ? "\\n" : "") + text;
      rlog.scrollTop = rlog.scrollHeight;
    }

    btnToggleLog.addEventListener('click', function() {
      const hidden = logWrap.classList.toggle('hidden');
      btnToggleLog.textContent = hidden ? 'Mostrar log' : 'Ocultar log';
    });

    function formatLocal(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso;
      return new Intl.DateTimeFormat(undefined, {
        year: 'numeric', month: 'short', day: '2-digit',
        hour: 'numeric', minute: '2-digit', second: '2-digit',
        hour12: true
      }).format(d);
    }
    function decorateSubject(subject) {
      const m = subject.match(/^([a-zA-Z]+)(\\(.+?\\))?(!)?:\\s/);
      const type = m?.[1]?.toLowerCase() || '';
      const breaking = !!m?.[3];
      const map = { feat:'✨', fix:'🐛', chore:'🧹', docs:'📝', refactor:'♻️', test:'🧪', perf:'⚡', build:'🏗️', ci:'🤖', style:'💄', revert:'⏪', security:'🔒' };
      const icon = breaking ? '💥' : (map[type] || '');
      return icon ? (icon + ' ' + subject) : subject;
    }
    function slugify(s) {
      return (s ?? "").toLowerCase().replace(/\\s+/g, "-").replace(/[^a-z0-9-]/g, "").slice(0, 40) || "pick";
    }
    function sanitizeBranchName(name) {
      let s = name.trim()
        .replace(/\\s+/g, "-")
        .replace(/^[\\/.]+|[\\/.]+$/g, "")
        .replace(/[^A-Za-z0-9._\\-\\/]/g, "-")
        .replace(/\\/{2,}/g, "/");
      if (!s) s = "pick";
      return s.slice(0, 80);
    }
    function firstSelectedSha() { return Array.from(selected)[0]; }

    function setSelected(sha, on) {
      if (on) selected.add(sha); else selected.delete(sha);
      count.textContent = selected.size + ' seleccionados';
    }

    function renderCommits(commits) {
      tbody.innerHTML = '';
      rlog.textContent = '';
      selected.clear();
      count.textContent = '';
      for (const c of commits) {
        const tr = document.createElement('tr');
        tr.dataset.sha = c.sha;

        const tdChk = document.createElement('td');
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.className = 'rowChk';
        tdChk.appendChild(chk);

        const tdSha = document.createElement('td');
        tdSha.className = 'sha';
        tdSha.textContent = c.short;

        const tdSubj = document.createElement('td');
        tdSubj.className = 'subj';
        tdSubj.textContent = decorateSubject(c.subject);
        tdSubj.title = c.subject;

        const tdAuthor = document.createElement('td');
        tdAuthor.className = 'meta';
        tdAuthor.textContent = c.author;

        const tdDate = document.createElement('td');
        tdDate.className = 'meta';
        tdDate.textContent = formatLocal(c.date);
        tdDate.title = c.date;

        tr.appendChild(tdChk);
        tr.appendChild(tdSha);
        tr.appendChild(tdSubj);
        tr.appendChild(tdAuthor);
        tr.appendChild(tdDate);

        const toggle = function(fromCheckbox) {
          chk.checked = fromCheckbox ? chk.checked : !chk.checked;
          tr.classList.toggle('selected', chk.checked);
          setSelected(c.sha, chk.checked);
        };

        tr.addEventListener('click', function() { toggle(false); });
        tr.addEventListener('dblclick', function() { vscode.postMessage({ type: 'openRemoteSelected', sha: c.sha }); });
        chk.addEventListener('click', function(e) { e.stopPropagation(); toggle(true); });

        tbody.appendChild(tr);
      }
      count.textContent = selected.size + ' seleccionados — ' + commits.length + ' mostrados';
    }

    function computeFinalBranch() {
      var name = branchName.value.trim();
      if (!name) {
        const first = firstSelectedSha();
        const firstRow = first ? tbody.querySelector('tr[data-sha="' + first + '"]') : null;
        var subject = "";
        if (firstRow) {
          const subjCell = firstRow.querySelector('.subj');
          subject = subjCell ? (subjCell.textContent || "") : "";
        }
        const shaShort = first ? first.substring(0,7) : "pick";
        name = shaShort + '-' + slugify(subject);
      }
      const prefix = prefixSel.value || "cherry";
      return sanitizeBranchName(prefix + '/' + name);
    }

    document.getElementById('reload').onclick = function() {
      tbody.innerHTML = '';
      count.textContent = 'Actualizando...';
      vscode.postMessage({ type: 'listCommits', branch: branchSel.value });
    };

    hdrChk.addEventListener('click', function() {
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const checkAll = hdrChk.checked;
      for (const tr of rows) {
        const chk = tr.querySelector('.rowChk');
        if (!!chk.checked !== checkAll) tr.click();
      }
    });

    branchSel.addEventListener('change', function() {
      count.textContent = 'Actualizando...';
      vscode.postMessage({ type: 'listCommits', branch: branchSel.value });
    });
    originSel.addEventListener('change', function() {});
    prefixSel.addEventListener('change', function() {});
    branchName.addEventListener('input', function() {});

    document.getElementById('pickOnly').onclick = function() {
      const list = Array.from(selected);
      vscode.postMessage({
        type: 'cherryPickMulti',
        shas: list,
        branchName: branchName.value,
        prefix: prefixSel.value,
        base: originSel.value,
        push: false
      });
    };

    document.getElementById('pick').onclick = function() {
      const list = Array.from(selected);
      vscode.postMessage({
        type: 'cherryPickAndPush', // flujo nuevo
        shas: list,
        branchName: branchName.value,
        prefix: prefixSel.value,
        base: originSel.value
      });
    };

    btnPickContinue.addEventListener('click', function() {
      vscode.postMessage({ type: 'cherryPickContinue' });
    });

    // init
    vscode.postMessage({ type: 'init' });
    vscode.postMessage({ type: 'listBranches' });

    window.addEventListener('message', function(e) {
      const msg = e.data;
      if (msg.type === 'init') {
        const prefixSelEl = document.getElementById('prefix');
        prefixSelEl.innerHTML = '';
        (msg.prefixes || ['cherry']).forEach(function(p) {
          const opt = document.createElement('option'); opt.value = p; opt.textContent = p; prefixSelEl.appendChild(opt);
        });
        if (msg.lastPrefix && (msg.prefixes || []).includes(msg.lastPrefix)) prefixSelEl.value = msg.lastPrefix;
        if (msg.defaultRemote) DEFAULT_REMOTE = msg.defaultRemote;

        // Recibe config GPG
        if (msg.gpg) {
          GPG_ENABLE = !!msg.gpg.enable;
          GPG_PROGRAM = msg.gpg.program || "gpg";
          GPG_KEYID = msg.gpg.keyId || "";
        }
      } else if (msg.type === 'branches') {
        branchSel.innerHTML = '';
        originSel.innerHTML = '';
        (msg.branches || []).forEach(function(b) {
          const opt1 = document.createElement('option');
          opt1.value = b.name;
          opt1.textContent = b.name + (b.type === 'remote' ? ' (remote)' : '');
          branchSel.appendChild(opt1);

          const opt2 = document.createElement('option');
          opt2.value = b.name;
          opt2.textContent = b.name + (b.type === 'remote' ? ' (remote)' : '');
          originSel.appendChild(opt2);
        });
        originSel.value = branchSel.value;
        vscode.postMessage({ type: 'listCommits', branch: branchSel.value });
      } else if (msg.type === 'commits') {
        renderCommits(msg.commits || []);
      } else if (msg.type === 'appendLog') {
        appendLog(msg.text || "");
      } else if (msg.type === 'showContinue') {
        btnPickContinue.classList.toggle('hidden', !msg.show);
        if (msg.show) appendLog('⚠️ Conflictos detectados. Resuelve en el editor y pulsa "Cherry-Pick Continue".');
      }
    });
  </script>
</body>
</html>`;
}

function getHtml(panel: vscode.WebviewPanel) { return makeHtml(panel.webview.cspSource); }
function getHtmlFromWebview(webview: vscode.Webview) { return makeHtml(webview.cspSource); }

/* ---------------------------- View Provider UI ---------------------------- */

class CherryPickViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "cherryPick.view";
  private _repoRoot: string | undefined;

  // Estado para "Continue" (por webview)
  private _pending: {
    hasConflict: boolean;
    baseLocal: string;
    finalBranch: string;
    remote: string;
  } | null = null;

  constructor(private readonly context: vscode.ExtensionContext) { }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getHtmlFromWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg.type === "init") {
          const { prefixes, gpg } = getConfig();
          const lastPrefix = this.context.workspaceState.get<string>("gitCherryPick.lastPrefix");
          if (!this._repoRoot) this._repoRoot = await findGitRoot();
          const defaultRemote = this._repoRoot ? await getDefaultRemote(this._repoRoot, webviewView.webview) : undefined;
          webviewView.webview.postMessage({ type: "init", prefixes, lastPrefix, defaultRemote, gpg });
          return;
        }

        if (msg.type === "listBranches") {
          this._repoRoot = await findGitRoot();
          if (!this._repoRoot) { await appendLogToWebview(webviewView.webview, "[ERROR] No se detectó un repositorio Git en el workspace."); return; }
          const { includeRemoteBranches } = getConfig();
          const branches = await getBranches(this._repoRoot, includeRemoteBranches, webviewView.webview);
          webviewView.webview.postMessage({ type: "branches", branches });
          return;
        }

        if (msg.type === "listCommits") {
          this._repoRoot = await findGitRoot();
          if (!this._repoRoot) { await appendLogToWebview(webviewView.webview, "[ERROR] No se detectó un repositorio Git en el workspace."); return; }
          const { logLimit } = getConfig();
          const branch = (msg.branch || "").trim();
          const commits = await getCommits(this._repoRoot, logLimit, branch, webviewView.webview);
          webviewView.webview.postMessage({ type: "commits", commits });
          return;
        }

        if (msg.type === "openRemoteSelected") {
          const sha = (msg.sha || "").trim();
          if (!sha) { await appendLogToWebview(webviewView.webview, "[ERROR] Selecciona al menos un commit."); return; }
          if (!this._repoRoot) this._repoRoot = await findGitRoot();
          const url = this._repoRoot ? await buildRemoteCommitUrl(this._repoRoot, sha, webviewView.webview) : undefined;
          if (url) vscode.env.openExternal(vscode.Uri.parse(url));
          else await appendLogToWebview(webviewView.webview, "[WARN] No se detectó remoto compatible (origin).");
          return;
        }

        /* -------- NUEVO flujo Cherry-Pick & Push -------- */
        if (msg.type === "cherryPickAndPush") {
          if (!this._repoRoot) this._repoRoot = await findGitRoot();
          if (!this._repoRoot) { await appendLogToWebview(webviewView.webview, "[ERROR] No se detectó un repositorio Git en el workspace."); return; }

          const { prefixes } = getConfig();
          const shas: string[] = (msg.shas || []).filter((s: string) => !!s);
          if (!shas.length) { await appendLogToWebview(webviewView.webview, "[ERROR] Selecciona al menos un commit."); return; }

          const baseRaw = (msg.base || "").trim();
          if (!baseRaw) { await appendLogToWebview(webviewView.webview, "[ERROR] Selecciona la rama origen (base)."); return; }
          const baseLocal = baseRaw.replace(/^origin\//, "");
          const remote = (await getDefaultRemote(this._repoRoot!, webviewView.webview)) || "origin";

          let branch = (msg.branchName || "").trim();
          if (!branch) {
            const first = shas[0];
            const subject = (await runGit(["show", "-s", "--pretty=%s", first], this._repoRoot!, webviewView.webview)).stdout.trim();
            const slug = slugify(subject);
            branch = `${first.substring(0, 7)}-${slug}`;
          }
          const prefix = (msg.prefix || prefixes[0] || "cherry");
          await this.context.workspaceState.update("gitCherryPick.lastPrefix", prefix);
          const finalBranch = sanitizeBranchName(`${prefix}/${branch}`);

          // 1) checkout base
          await appendLogToWebview(webviewView.webview, `Paso 1: checkout ${baseLocal}`);
          try {
            await runGit(["checkout", baseLocal], this._repoRoot!, webviewView.webview);
          } catch {
            await appendLogToWebview(webviewView.webview, `Rama local '${baseLocal}' no existe. Creando tracking desde origin/${baseLocal}...`);
            await runGit(["checkout", "-b", baseLocal, "--track", `origin/${baseLocal}`], this._repoRoot!, webviewView.webview);
          }

          // 2) pull origin base
          await appendLogToWebview(webviewView.webview, `Paso 2: pull ${remote} ${baseLocal}`);
          await runGit(["pull", remote, baseLocal], this._repoRoot!, webviewView.webview);

          // 3) cherry-pick -S <sha...>
          let hadConflict = false;
          for (const sha of shas) {
            try {
              await appendLogToWebview(webviewView.webview, `Paso 3: cherry-pick firmado (GPG) de ${sha}`);
              await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", sha], this._repoRoot!, webviewView.webview);
              await traceHeadSignature(this._repoRoot!, webviewView.webview);
            } catch (err: any) {
              const outMsg = (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err));
              await appendLogToWebview(webviewView.webview, `⛔ Conflictos durante cherry-pick de ${sha}.\n${outMsg}`);
              hadConflict = true;
              break;
            }
          }

          if (!hadConflict) {
            // 4) checkout -b finalBranch
            await appendLogToWebview(webviewView.webview, `Paso 4: checkout -b ${finalBranch}`);
            await runGit(["checkout", "-b", finalBranch], this._repoRoot!, webviewView.webview);

            // 5) push --set-upstream origin finalBranch
            await appendLogToWebview(webviewView.webview, `Paso 5: push --set-upstream ${remote} ${finalBranch}`);
            await runGit(["push", "--set-upstream", remote, finalBranch], this._repoRoot!, webviewView.webview);

            vscode.window.showInformationMessage(`Cherry-pick aplicado y rama '${finalBranch}' publicada.`);
            this._pending = null;
            webviewView.webview.postMessage({ type: "showContinue", show: false });
            return;
          }

          // Conflictos: habilitar "Continue"
          this._pending = { hasConflict: true, baseLocal, finalBranch, remote };
          webviewView.webview.postMessage({ type: "showContinue", show: true });
          await appendLogToWebview(webviewView.webview, "⚠️ Resuelve los conflictos y pulsa 'Cherry-Pick Continue'.");
          return;
        }

        if (msg.type === "cherryPickContinue") {
          if (!this._repoRoot) this._repoRoot = await findGitRoot();
          if (!this._repoRoot) { await appendLogToWebview(webviewView.webview, "[ERROR] No se detectó un repositorio Git en el workspace."); return; }
          if (!this._pending || !this._pending.hasConflict) {
            await appendLogToWebview(webviewView.webview, "[ERROR] No hay un cherry-pick en estado de conflicto pendiente.");
            return;
          }

          const { finalBranch, remote } = this._pending;

          // add . + continue
          await appendLogToWebview(webviewView.webview, `Paso extra: git add .`);
          await runGit(["add", "."], this._repoRoot!, webviewView.webview);

          await appendLogToWebview(webviewView.webview, `Paso extra: git cherry-pick --continue (firmado)`);
          await runGit([...getGpgOverrides(), "cherry-pick", "--continue"], this._repoRoot!, webviewView.webview);
          await traceHeadSignature(this._repoRoot!, webviewView.webview);

          // crear rama y push
          await appendLogToWebview(webviewView.webview, `Paso 4: checkout -b ${finalBranch}`);
          await runGit(["checkout", "-b", finalBranch], this._repoRoot!, webviewView.webview);

          await appendLogToWebview(webviewView.webview, `Paso 5/6: push --set-upstream ${remote} ${finalBranch}`);
          await runGit(["push", "--set-upstream", remote, finalBranch], this._repoRoot!, webviewView.webview);

          vscode.window.showInformationMessage(`Cherry-pick continuado y rama '${finalBranch}' publicada.`);
          this._pending = null;
          webviewView.webview.postMessage({ type: "showContinue", show: false });
          return;
        }

        /* --------------------- Flujo "Cherry Pick" (solo) -------------------- */
        if (msg.type === "cherryPickMulti") {
          if (!this._repoRoot) this._repoRoot = await findGitRoot();
          if (!this._repoRoot) { await appendLogToWebview(webviewView.webview, "[ERROR] No se detectó un repositorio Git en el workspace."); return; }

          const { prefixes, allowEmpty } = getConfig();
          const shas: string[] = (msg.shas || []).filter((s: string) => !!s);
          if (!shas.length) { await appendLogToWebview(webviewView.webview, "[ERROR] Selecciona al menos un commit."); return; }

          let branch = (msg.branchName || "").trim();
          if (!branch) {
            const first = shas[0];
            const subject = (await runGit(["show", "-s", "--pretty=%s", first], this._repoRoot!, webviewView.webview)).stdout.trim();
            const slug = slugify(subject);
            branch = `${first.substring(0, 7)}-${slug}`;
          }
          const prefix = (msg.prefix || prefixes[0] || "cherry");
          await this.context.workspaceState.update("gitCherryPick.lastPrefix", prefix);
          const fullBranch = sanitizeBranchName(`${prefix}/${branch}`);

          let finalBranch = fullBranch;
          let suffix = 2;
          while (await branchExists(this._repoRoot!, finalBranch, webviewView.webview)) finalBranch = `${fullBranch}-${suffix++}`;

          const base = (msg.base || "").trim();
          await appendLogToWebview(webviewView.webview, `Creando rama '${finalBranch}' desde '${base || "HEAD"}'`);
          await runGit(["checkout", "--no-track", "-b", finalBranch, ...(base ? [base] : [])], this._repoRoot!, webviewView.webview);

          for (const sha of shas) {
            try {
              await appendLogToWebview(webviewView.webview, `Aplicando cherry-pick (GPG) de ${sha}...`);
              await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", sha], this._repoRoot!, webviewView.webview);
              await traceHeadSignature(this._repoRoot!, webviewView.webview);
            } catch (err: any) {
              const outMsg = (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err));
              if (/previous cherry-pick is now empty|The previous cherry-pick is now empty/i.test(outMsg)) {
                if (allowEmpty) {
                  await runGit([...getGpgOverrides(), "commit", "-S", "--allow-empty", "-m", `chore: empty cherry-pick ${sha}`], this._repoRoot!, webviewView.webview);
                  await traceHeadSignature(this._repoRoot!, webviewView.webview);
                } else {
                  await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", "--skip"], this._repoRoot!, webviewView.webview);
                }
                continue;
              }
              await appendLogToWebview(webviewView.webview, `[ERROR] Error con ${sha} en '${finalBranch}':\n${outMsg}`);
              return;
            }
          }

          vscode.window.showInformationMessage(`Cherry-pick aplicado (${shas.length}) en '${finalBranch}'.`);
          return;
        }

      } catch (err: any) {
        await appendLogToWebview(webviewView.webview, `[ERROR] ${ (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err)) }`);
      }
    });
  }
}

/* ------------------------------ Extension API ----------------------------- */

export function activate(context: vscode.ExtensionContext) {
  logOutput("[cherry-pick] extension activated");
  const provider = new CherryPickViewProvider(context);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(CherryPickViewProvider.viewType, provider));

  const disposable = vscode.commands.registerCommand("gitCherryPick.open", async () => {
    const root = await findGitRoot();
    if (!root) { logOutput("[ERROR] No se detectó un repo Git en el workspace."); return; }

    const panel = vscode.window.createWebviewPanel("gitCherryPick", "Git Cherry-Pick", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    panel.webview.html = getHtml(panel);

    let pending: { hasConflict: boolean; baseLocal: string; finalBranch: string; remote: string } | null = null;

    panel.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg.type === "init") {
          const { prefixes, gpg } = getConfig();
          const lastPrefix = context.workspaceState.get<string>("gitCherryPick.lastPrefix");
          const defaultRemote = await getDefaultRemote(root, panel.webview);
          panel.webview.postMessage({ type: "init", prefixes, lastPrefix, defaultRemote, gpg });
          return;
        }

        if (msg.type === "listBranches") {
          const { includeRemoteBranches } = getConfig();
          const branches = await getBranches(root, includeRemoteBranches, panel.webview);
          panel.webview.postMessage({ type: "branches", branches });
          return;
        }

        if (msg.type === "listCommits") {
          const { logLimit } = getConfig();
          const branch = (msg.branch || "").trim();
          const commits = await getCommits(root, logLimit, branch, panel.webview);
          panel.webview.postMessage({ type: "commits", commits });
          return;
        }

        if (msg.type === "openRemoteSelected") {
          const sha = (msg.sha || "").trim();
          if (!sha) { await appendLogToWebview(panel.webview, "[ERROR] Selecciona al menos un commit."); return; }
          const url = await buildRemoteCommitUrl(root, sha, panel.webview);
          if (url) vscode.env.openExternal(vscode.Uri.parse(url));
          else await appendLogToWebview(panel.webview, "[WARN] No se detectó remoto compatible (origin).");
          return;
        }

        if (msg.type === "cherryPickAndPush") {
          const { prefixes } = getConfig();
          const shas: string[] = (msg.shas || []).filter((s: string) => !!s);
          if (!shas.length) { await appendLogToWebview(panel.webview, "[ERROR] Selecciona al menos un commit."); return; }

          const baseRaw = (msg.base || "").trim();
          if (!baseRaw) { await appendLogToWebview(panel.webview, "[ERROR] Selecciona la rama origen (base)."); return; }
          const baseLocal = baseRaw.replace(/^origin\//, "");
          const remote = (await getDefaultRemote(root, panel.webview)) || "origin";

          let branch = (msg.branchName || "").trim();
          if (!branch) {
            const first = shas[0];
            const subject = (await runGit(["show", "-s", "--pretty=%s", first], root, panel.webview)).stdout.trim();
            const slug = slugify(subject);
            branch = `${first.substring(0, 7)}-${slug}`;
          }
          const prefix = (msg.prefix || prefixes[0] || "cherry");
          await context.workspaceState.update("gitCherryPick.lastPrefix", prefix);
          const finalBranch = sanitizeBranchName(`${prefix}/${branch}`);

          await appendLogToWebview(panel.webview, `Paso 1: checkout ${baseLocal}`);
          try {
            await runGit(["checkout", baseLocal], root, panel.webview);
          } catch {
            await appendLogToWebview(panel.webview, `Rama local '${baseLocal}' no existe. Creando tracking desde origin/${baseLocal}...`);
            await runGit(["checkout", "-b", baseLocal, "--track", `origin/${baseLocal}`], root, panel.webview);
          }

          await appendLogToWebview(panel.webview, `Paso 2: pull ${remote} ${baseLocal}`);
          await runGit(["pull", remote, baseLocal], root, panel.webview);

          let hadConflict = false;
          for (const sha of shas) {
            try {
              await appendLogToWebview(panel.webview, `Paso 3: cherry-pick firmado (GPG) de ${sha}`);
              await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", sha], root, panel.webview);
              await traceHeadSignature(root, panel.webview);
            } catch (err: any) {
              const outMsg = (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err));
              await appendLogToWebview(panel.webview, `⛔ Conflictos durante cherry-pick de ${sha}.\n${outMsg}`);
              hadConflict = true;
              break;
            }
          }

          if (!hadConflict) {
            await appendLogToWebview(panel.webview, `Paso 4: checkout -b ${finalBranch}`);
            await runGit(["checkout", "-b", finalBranch], root, panel.webview);

            await appendLogToWebview(panel.webview, `Paso 5: push --set-upstream ${remote} ${finalBranch}`);
            await runGit(["push", "--set-upstream", remote, finalBranch], root, panel.webview);

            vscode.window.showInformationMessage(`Cherry-pick aplicado y rama '${finalBranch}' publicada.`);
            pending = null;
            panel.webview.postMessage({ type: "showContinue", show: false });
            return;
          }

          pending = { hasConflict: true, baseLocal, finalBranch, remote };
          panel.webview.postMessage({ type: "showContinue", show: true });
          await appendLogToWebview(panel.webview, "⚠️ Resuelve los conflictos y pulsa 'Cherry-Pick Continue'.");
          return;
        }

        if (msg.type === "cherryPickContinue") {
          if (!pending || !pending.hasConflict) {
            await appendLogToWebview(panel.webview, "[ERROR] No hay un cherry-pick en estado de conflicto pendiente.");
            return;
          }
          const { finalBranch, remote } = pending;

          await appendLogToWebview(panel.webview, `Paso extra: git add .`);
          await runGit(["add", "."], root, panel.webview);

          await appendLogToWebview(panel.webview, `Paso extra: git cherry-pick --continue (firmado)`);
          await runGit([...getGpgOverrides(), "cherry-pick", "--continue"], root, panel.webview);
          await traceHeadSignature(root, panel.webview);

          await appendLogToWebview(panel.webview, `Paso 4: checkout -b ${finalBranch}`);
          await runGit(["checkout", "-b", finalBranch], root, panel.webview);

          await appendLogToWebview(panel.webview, `Paso 5/6: push --set-upstream ${remote} ${finalBranch}`);
          await runGit(["push", "--set-upstream", remote, finalBranch], root, panel.webview);

          vscode.window.showInformationMessage(`Cherry-pick continuado y rama '${finalBranch}' publicada.`);
          pending = null;
          panel.webview.postMessage({ type: "showContinue", show: false });
          return;
        }

        // Flujo "solo cherry-pick"
        if (msg.type === "cherryPickMulti") {
          const { prefixes, allowEmpty } = getConfig();
          const shas: string[] = (msg.shas || []).filter((s: string) => !!s);
          if (!shas.length) { await appendLogToWebview(panel.webview, "[ERROR] Selecciona al menos un commit."); return; }

          let branch = (msg.branchName || "").trim();
          if (!branch) {
            const first = shas[0];
            const subject = (await runGit(["show", "-s", "--pretty=%s", first], root, panel.webview)).stdout.trim();
            const slug = slugify(subject);
            branch = `${first.substring(0, 7)}-${slug}`;
          }
          const prefix = (msg.prefix || prefixes[0] || "cherry");
          await context.workspaceState.update("gitCherryPick.lastPrefix", prefix);
          const fullBranch = sanitizeBranchName(`${prefix}/${branch}`);

          let finalBranch = fullBranch;
          let suffix = 2;
          while (await branchExists(root, finalBranch, panel.webview)) finalBranch = `${fullBranch}-${suffix++}`;

          const base = (msg.base || "").trim();
          await appendLogToWebview(panel.webview, `Creando rama '${finalBranch}' desde '${base || "HEAD"}'`);
          await runGit(["checkout", "--no-track", "-b", finalBranch, ...(base ? [base] : [])], root, panel.webview);

          for (const sha of shas) {
            try {
              await appendLogToWebview(panel.webview, `Aplicando cherry-pick (GPG) de ${sha}...`);
              await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", sha], root, panel.webview);
              await traceHeadSignature(root, panel.webview);
            } catch (err: any) {
              const outMsg = (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err));
              if (/previous cherry-pick is now empty|The previous cherry-pick is now empty/i.test(outMsg)) {
                if (allowEmpty) {
                  await runGit([...getGpgOverrides(), "commit", "-S", "--allow-empty", "-m", `chore: empty cherry-pick ${sha}`], root, panel.webview);
                  await traceHeadSignature(root, panel.webview);
                } else {
                  await runGit([...getGpgOverrides(), "cherry-pick", "-x", "-S", "--skip"], root, panel.webview);
                }
                continue;
              }
              await appendLogToWebview(panel.webview, `[ERROR] Error con ${sha} en '${finalBranch}':\n${outMsg}`);
              return;
            }
          }

          vscode.window.showInformationMessage(`Cherry-pick aplicado (${shas.length}) en '${finalBranch}'.`);
          return;
        }

      } catch (err: any) {
        await appendLogToWebview(panel.webview, `[ERROR] ${ (err && (err.stderr || err.stdout)) ? (err.stderr || err.stdout) : (err?.message ?? String(err)) }`);
      }
    });
  });

  context.subscriptions.push(disposable);
}

export function deactivate() { out.dispose(); }
