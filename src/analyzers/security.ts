import { createHash } from 'node:crypto';
import path from 'node:path/posix';
import { isScriptFile, ts, walk, getJsxAttribute } from '../adapters/typescript/ast.js';
import type { Confidence, RawFinding, Rule } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { nodeFinding, sourceOf } from './helpers.js';

interface SecretPattern {
  name: string;
  re: RegExp;
  confidence: Confidence;
  /** Capture group holding the secret (default: whole match). */
  group?: number;
  minEntropy?: number;
}

export const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'AWS access key ID', re: /\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b/, confidence: 'high', group: 1 },
  {
    name: 'AWS secret access key',
    re: /aws.{0,20}(?:secret|private).{0,20}['"`:=\s]([0-9a-zA-Z/+]{40})(?![0-9a-zA-Z/+])/i,
    confidence: 'high',
    group: 1,
    minEntropy: 4,
  },
  { name: 'GitHub token', re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255})\b/, confidence: 'high', group: 1 },
  { name: 'GitHub fine-grained token', re: /\b(github_pat_[A-Za-z0-9_]{60,255})\b/, confidence: 'high', group: 1 },
  { name: 'GitLab token', re: /\b(glpat-[A-Za-z0-9_-]{20,})\b/, confidence: 'high', group: 1 },
  { name: 'Slack token', re: /\b(xox[abposr]-[A-Za-z0-9-]{10,})\b/, confidence: 'high', group: 1 },
  { name: 'Slack webhook', re: /(https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+)/, confidence: 'high', group: 1 },
  { name: 'Stripe live key', re: /\b((?:sk|rk)_live_[0-9a-zA-Z]{20,})\b/, confidence: 'high', group: 1 },
  { name: 'Google API key', re: /\b(AIza[0-9A-Za-z_-]{35})\b/, confidence: 'high', group: 1 },
  { name: 'OpenAI API key', re: /\b(sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,})\b/, confidence: 'high', group: 1 },
  { name: 'Anthropic API key', re: /\b(sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,})\b/, confidence: 'high', group: 1 },
  { name: 'npm token', re: /\b(npm_[A-Za-z0-9]{36})\b/, confidence: 'high', group: 1 },
  { name: 'SendGrid key', re: /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/, confidence: 'high', group: 1 },
  { name: 'Twilio API key', re: /\b(SK[0-9a-fA-F]{32})\b/, confidence: 'medium', group: 1, minEntropy: 3.5 },
  { name: 'private key', re: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----)/, confidence: 'high', group: 1 },
  { name: 'JSON Web Token', re: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/, confidence: 'medium', group: 1 },
  {
    name: 'credentials in connection string',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql):\/\/[^\s:@/'"`]+:([^\s@/'"`]{4,})@/i,
    confidence: 'high',
    group: 1,
  },
  {
    name: 'hardcoded credential',
    re: /\b(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|bearer)\b["']?\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/i,
    confidence: 'medium',
    group: 1,
    minEntropy: 3.2,
  },
];

const PLACEHOLDER =
  /^(x+|\*+|\.+|-+|<.*>|\$\{.*\}|\{\{.*\}\}|%.*%|changeme|change_me|password|secret|example|sample|dummy|test|testing|fake|placeholder|your[-_].*|my[-_].*|todo|redacted|none|null|undefined|process\.env.*|env\..*)$/i;

export function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Never print a secret: keep a short prefix and the length. */
export function redact(secret: string): string {
  if (secret.startsWith('-----BEGIN')) return secret;
  return `${secret.slice(0, 4)}…(${secret.length} chars)`;
}

const SENSITIVE_FILE =
  /(^|\/)(\.env(\.(?![\w.-]*(example|sample|template|dist|defaults|schema))[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx|jks|keystore|ppk)|\.npmrc|\.pypirc|credentials(\.json)?|service[-_]account[^/]*\.json|\.htpasswd)$/i;

export function scanLineForSecrets(text: string): Array<{ pattern: SecretPattern; secret: string }> {
  const hits: Array<{ pattern: SecretPattern; secret: string }> = [];
  for (const p of SECRET_PATTERNS) {
    const m = p.re.exec(text);
    if (!m) continue;
    const secret = m[p.group ?? 0] ?? m[0];
    if (PLACEHOLDER.test(secret)) continue;
    if (p.minEntropy && shannonEntropy(secret) < p.minEntropy) continue;
    hits.push({ pattern: p, secret });
    if (p.confidence === 'high') break; // one finding per line is enough
  }
  return hits;
}

const SANITIZERS = /(sanitize|purify|dompurify|xss|escape|sanitizeHtml|safeHtml)/i;

const secretsAndUnsafeOps: Rule = {
  meta: RULE_CATALOG.RG019,
  // Every text file: secrets end up in config, docs and fixtures too.
  appliesTo: () => true,
  checkFile(file, ctx) {
    const out: RawFinding[] = [];
    const all = file.content.split('\n');
    for (const line of file.changed.addedLines) {
      const text = all[line - 1];
      if (!text || text.length > 5000) continue;
      for (const { pattern, secret } of scanLineForSecrets(text)) {
        out.push({
          file: file.path,
          line,
          scope: 'line',
          message: `Possible ${pattern.name} committed (${redact(secret)}).`,
          suggestion: 'Remove it, rotate the credential (it is now in git history), and load it from a secret store or environment variable.',
          confidence: pattern.confidence,
          key: `secret:${createHash('sha256').update(secret).digest('hex').slice(0, 16)}`,
        });
      }
    }
    if (!isScriptFile(file.path) || !Boolean(ctx.ruleOptions.unsafeOperations ?? true)) return out;
    const sf = sourceOf(file);
    walk(sf, (n) => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const callee = n.expression.getText(sf);
        if (callee === 'eval' || (ts.isNewExpression(n) && callee === 'Function')) {
          out.push(
            nodeFinding(file, n, `${callee === 'eval' ? 'eval()' : 'new Function()'} executes strings as code.`, {
              suggestion: 'Use a data-driven approach or a safe parser.',
              confidence: 'high',
              severity: 'warning',
              keyPrefix: 'eval:',
            }),
          );
        }
        if (
          /^(window\.)?(setTimeout|setInterval)$/.test(callee) &&
          n.arguments?.[0] &&
          (ts.isStringLiteral(n.arguments[0]) || ts.isTemplateExpression(n.arguments[0]))
        ) {
          out.push(
            nodeFinding(file, n, `${callee}() with a string argument evaluates code.`, {
              suggestion: 'Pass a function instead.',
              confidence: 'high',
              severity: 'warning',
              keyPrefix: 'timer-eval:',
            }),
          );
        }
        if (/^document\.(write|writeln)$/.test(callee)) {
          out.push(
            nodeFinding(file, n, `${callee}() injects raw HTML.`, {
              suggestion: 'Build DOM nodes or render through React.',
              confidence: 'high',
              severity: 'warning',
              keyPrefix: 'doc-write:',
            }),
          );
        }
        if (/(^|\.)(exec|execSync)$/.test(callee) && n.arguments?.[0] && (ts.isTemplateExpression(n.arguments[0]) || ts.isBinaryExpression(n.arguments[0]))) {
          out.push(
            nodeFinding(file, n, `${callee}() builds a shell command from interpolated values (command injection risk).`, {
              suggestion: 'Use execFile/spawn with an argument array.',
              confidence: 'medium',
              severity: 'warning',
              keyPrefix: 'shell:',
            }),
          );
        }
        if (/\.insertAdjacentHTML$/.test(callee) && n.arguments?.[1] && !SANITIZERS.test(n.arguments[1].getText(sf))) {
          out.push(
            nodeFinding(file, n, 'insertAdjacentHTML() with unsanitised content.', {
              suggestion: 'Sanitise the HTML or build DOM nodes.',
              confidence: 'medium',
              severity: 'warning',
              keyPrefix: 'html:',
            }),
          );
        }
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) &&
        /^(innerHTML|outerHTML)$/.test(n.left.name.text)
      ) {
        const rhs = n.right;
        const literal = ts.isStringLiteral(rhs) || ts.isNoSubstitutionTemplateLiteral(rhs);
        if (!literal && !SANITIZERS.test(rhs.getText(sf))) {
          out.push(
            nodeFinding(file, n, `Assigning unsanitised content to ${n.left.name.text}.`, {
              suggestion: 'Use textContent, sanitise the HTML, or render through React.',
              confidence: 'medium',
              severity: 'warning',
              keyPrefix: 'html:',
            }),
          );
        }
      }
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const attr = getJsxAttribute(n, 'dangerouslySetInnerHTML');
        if (attr && !SANITIZERS.test(attr.getText(sf))) {
          out.push(
            nodeFinding(file, attr, 'dangerouslySetInnerHTML without visible sanitisation (XSS risk).', {
              suggestion: 'Sanitise the HTML (e.g. DOMPurify) or render structured content.',
              confidence: 'medium',
              severity: 'warning',
              keyPrefix: 'dangerous-html:',
            }),
          );
        }
      }
    });
    return out;
  },
  checkChange(ctx) {
    const out: RawFinding[] = [];
    for (const f of ctx.change.files) {
      if (f.status === 'deleted') continue;
      if (ctx.mode === 'changed-files' && f.status === 'modified') continue;
      if (!SENSITIVE_FILE.test(f.path)) continue;
      if (path.basename(f.path) === '.npmrc' && !/_auth(Token)?\s*=|:_password\s*=/.test(f.headContent ?? '')) continue;
      out.push({
        file: f.path,
        line: 1,
        scope: 'change',
        message: `Sensitive file committed: ${path.basename(f.path)}.`,
        suggestion: 'Remove it from the repository, rotate anything it contained, and add it to .gitignore.',
        confidence: 'high',
        key: 'sensitive-file',
      });
    }
    return out;
  },
};

export const securityRules: Rule[] = [secretsAndUnsafeOps];
