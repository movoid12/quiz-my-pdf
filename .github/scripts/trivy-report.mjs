#!/usr/bin/env node
// Scans the repo with Trivy (vulnerabilities + misconfigurations), builds an HTML report
// with Trivy's default template, and upserts the markdown summary as a PR comment.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPORT_DIR = 'trivy-report';
const JSON_REPORT = join(REPORT_DIR, 'report.json');
const HTML_REPORT = join(REPORT_DIR, 'report.html');
const COMMENT_FILE = join(REPORT_DIR, 'comment.md');
const COMMENT_MARKER = '<!-- trivy-pr-report -->';
const MAX_ROWS = 100;
const SEVERITIES = ['CRITICAL', 'HIGH'];

function run(command, args) {
  execFileSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function countBySeverity(items) {
  const counts = Object.fromEntries(
    SEVERITIES.map((severity) => [severity, 0]),
  );
  for (const item of items) {
    counts[item.Severity] += 1;
  }
  return counts;
}

function summaryRow(label, counts) {
  const total = SEVERITIES.reduce((sum, severity) => sum + counts[severity], 0);
  const cells = SEVERITIES.map((severity) => counts[severity]);
  return `| ${label} | ${cells.join(' | ')} | ${total} |`;
}

function idCell(item) {
  const id = escapeCell(item.ID ?? item.VulnerabilityID);
  if (!item.PrimaryURL) {
    return id;
  }
  return `[${id}](${item.PrimaryURL})`;
}

function section(title, headers, rows, total) {
  const shown = rows.slice(0, MAX_ROWS);
  const lines = [
    `### ${title} (${total})`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...shown,
  ];
  if (rows.length > shown.length) {
    lines.push(
      '',
      `_Showing first ${shown.length} of ${total}. See the HTML report for all findings._`,
    );
  }
  return lines.join('\n');
}

export function buildComment(report) {
  const vulnerabilities = [];
  const misconfigurations = [];

  for (const result of report.Results ?? []) {
    for (const vulnerability of result.Vulnerabilities ?? []) {
      vulnerabilities.push({ ...vulnerability, target: result.Target });
    }
    for (const misconfiguration of result.Misconfigurations ?? []) {
      misconfigurations.push({ ...misconfiguration, target: result.Target });
    }
  }

  const bySeverity = (a, b) =>
    SEVERITIES.indexOf(a.Severity) - SEVERITIES.indexOf(b.Severity);
  vulnerabilities.sort(bySeverity);
  misconfigurations.sort(bySeverity);

  const vulnCounts = countBySeverity(vulnerabilities);
  const misconfigCounts = countBySeverity(misconfigurations);
  const lines = [
    COMMENT_MARKER,
    '## 🛡️ Trivy Security Report',
    '',
    'Scanned **vulnerabilities** and **misconfigurations**.',
    '',
    '| Scanner | Critical | High | Total |',
    '| --- | ---: | ---: | ---: |',
    summaryRow('Vulnerabilities', vulnCounts),
    summaryRow('Misconfigurations', misconfigCounts),
  ];

  const runUrl =
    process.env.GITHUB_SERVER_URL &&
    process.env.GITHUB_REPOSITORY &&
    process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;
  if (runUrl) {
    lines.push(
      '',
      `[Download the full HTML report](${runUrl}) from the workflow run artifacts.`,
    );
  }

  if (vulnerabilities.length === 0 && misconfigurations.length === 0) {
    lines.push('', '✅ No vulnerabilities or misconfigurations found.');
  }

  if (vulnerabilities.length > 0) {
    const rows = vulnerabilities.map(
      (item) =>
        `| ${escapeCell(item.Severity)} | ${idCell(item)} | ${escapeCell(item.PkgName)} | ${escapeCell(item.InstalledVersion)} | ${escapeCell(item.FixedVersion) || '—'} | ${escapeCell(item.Title)} |`,
    );
    lines.push(
      '',
      section(
        'Vulnerabilities',
        ['Severity', 'ID', 'Package', 'Installed', 'Fixed', 'Title'],
        rows,
        vulnerabilities.length,
      ),
    );
  }

  if (misconfigurations.length > 0) {
    const rows = misconfigurations.map(
      (item) =>
        `| ${escapeCell(item.Severity)} | ${idCell(item)} | ${escapeCell(item.target)} | ${escapeCell(item.Title)} | ${escapeCell(item.Message)} |`,
    );
    lines.push(
      '',
      section(
        'Misconfigurations',
        ['Severity', 'ID', 'Target', 'Check', 'Message'],
        rows,
        misconfigurations.length,
      ),
    );
  }

  return `${lines.join('\n')}\n`;
}

async function upsertPullRequestComment(body) {
  const missingEnv = ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'PR_NUMBER'].filter(
    (name) => !process.env[name],
  );
  if (missingEnv.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missingEnv.join(', ')}`,
    );
  }
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;

  const headers = new Headers();
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');
  headers.set('X-GitHub-Api-Version', '2022-11-28');

  const commentsUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`;
  // shortcut: only looks through the first 100 PR comments for the sticky report; paginate if PRs get very busy.
  const listResponse = await fetch(`${commentsUrl}?per_page=100`, { headers });
  if (!listResponse.ok) {
    throw new Error(
      `Failed to list PR comments: ${listResponse.status} ${await listResponse.text()}`,
    );
  }
  const comments = await listResponse.json();
  const existing = comments.find((comment) =>
    comment.body?.includes(COMMENT_MARKER),
  );

  const response = existing
    ? await fetch(
        `https://api.github.com/repos/${repo}/issues/comments/${existing.id}`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ body }),
        },
      )
    : await fetch(commentsUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body }),
      });

  if (!response.ok) {
    throw new Error(
      `Failed to post PR comment: ${response.status} ${await response.text()}`,
    );
  }
}

async function main() {
  mkdirSync(REPORT_DIR, { recursive: true });

  run('trivy', [
    'fs',
    '--scanners',
    'vuln,misconfig',
    '--severity',
    'CRITICAL,HIGH',
    '--format',
    'json',
    '--output',
    JSON_REPORT,
    '.',
  ]);

  const trivyPath = execFileSync('sh', ['-c', 'command -v trivy'], {
    encoding: 'utf8',
  }).trim();
  const htmlTemplate = join(dirname(trivyPath), 'contrib', 'html.tpl');
  if (!existsSync(htmlTemplate)) {
    throw new Error(`Trivy default template not found at ${htmlTemplate}`);
  }
  run('trivy', [
    'convert',
    '--format',
    'template',
    '--template',
    `@${htmlTemplate}`,
    '--output',
    HTML_REPORT,
    JSON_REPORT,
  ]);

  const report = JSON.parse(readFileSync(JSON_REPORT, 'utf8'));
  const comment = buildComment(report);
  writeFileSync(COMMENT_FILE, comment);

  if (process.env.PR_NUMBER) {
    await upsertPullRequestComment(comment);
    console.log('Posted Trivy report comment on PR');
  } else {
    console.log(comment);
    console.log('PR_NUMBER not set, skipping PR comment');
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
