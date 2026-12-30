import { CONFIG_PATH, WORKFLOW_PATH, configYaml, newFileUrl, parseRepo, validBranch, workflowYaml } from './generator.js';

const form = document.getElementById('form');
const $ = (id) => document.getElementById(id);
const texts = { workflow: '', config: '' };

function readForm() {
  const d = new FormData(form);
  return {
    repoRaw: String(d.get('repo') ?? ''),
    branch: String(d.get('branch') ?? '').trim(),
    mode: String(d.get('mode') ?? 'warn'),
    apiClient: String(d.get('apiClient') ?? ''),
    tokens: String(d.get('tokens') ?? ''),
    ignore: String(d.get('ignore') ?? ''),
    layers: d.has('layers'),
    cache: d.has('cache'),
    keepReports: d.has('keepReports'),
    codeScanning: d.has('codeScanning'),
  };
}

function setLink(a, href) {
  if (href) {
    a.href = href;
    a.removeAttribute('aria-disabled');
  } else {
    a.removeAttribute('href');
    a.setAttribute('aria-disabled', 'true');
  }
}

function render() {
  const o = readForm();
  texts.workflow = workflowYaml(o);
  texts.config = configYaml(o);
  $('workflow').textContent = texts.workflow;
  $('config').textContent = texts.config;

  const repo = parseRepo(o.repoRaw);
  const branchOk = validBranch(o.branch);
  $('repo-error').hidden = !o.repoRaw.trim() || Boolean(repo);
  $('branch-error').hidden = branchOk;
  $('repo').setAttribute('aria-invalid', String(Boolean(o.repoRaw.trim()) && !repo));
  $('branch').setAttribute('aria-invalid', String(!branchOk));
  for (const el of document.querySelectorAll('.branch-name')) el.textContent = branchOk ? o.branch : 'your default branch';

  const ready = Boolean(repo) && branchOk;
  setLink($('open-workflow'), ready ? newFileUrl(repo, o.branch, WORKFLOW_PATH, texts.workflow) : undefined);
  setLink($('open-config'), ready ? newFileUrl(repo, o.branch, CONFIG_PATH, texts.config) : undefined);
  $('needs-repo').hidden = ready;
  $('rules-link').href = repo
    ? `https://github.com/${repo}/settings/rules`
    : 'https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository';

  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (o.branch && o.branch !== 'main') params.set('branch', o.branch);
  history.replaceState(null, '', params.size ? `?${params}` : location.pathname);
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (btn) {
    try {
      await navigator.clipboard.writeText(texts[btn.dataset.copy]);
      toast('Copied to clipboard');
    } catch {
      toast('Copy failed. Select the text and copy it manually.');
    }
    return;
  }
  const link = e.target.closest('a[aria-disabled="true"]');
  if (link) {
    e.preventDefault();
    $('repo').focus();
    toast('Enter your repository first');
  }
});

form.addEventListener('input', render);
form.addEventListener('change', render);
form.addEventListener('submit', (e) => e.preventDefault());

// Pre-fill from ?repo=owner/name&branch=x so the page can be shared as a link.
const params = new URLSearchParams(location.search);
if (params.get('repo')) $('repo').value = params.get('repo');
if (params.get('branch')) $('branch').value = params.get('branch');
render();
