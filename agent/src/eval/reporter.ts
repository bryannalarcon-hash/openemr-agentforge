/**
 * Reporters. Each reporter is a pure function that turns an EvalReport
 * into a serialized form (JSON / Markdown / JUnit XML / console string).
 * Side effects (file writes, stdout) live in cli.ts so reporters stay
 * testable.
 *
 * @package   AgentForge
 */

import type { CaseResult, EvalReport } from './runner.ts';

export function reportToJson(report: EvalReport): string {
  return JSON.stringify(report, null, 2);
}

export function reportToMarkdown(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`# Eval report: ${report.suite}`);
  lines.push('');
  lines.push(`- Started: ${report.startedAt}`);
  lines.push(`- Finished: ${report.finishedAt}`);
  lines.push(`- Total: ${report.total}`);
  lines.push(`- Passed: ${report.passed}`);
  lines.push(`- Failed: ${report.failed}`);
  lines.push(`- Duration: ${report.totalDurationMs} ms`);
  lines.push(`- Cost: $${report.totalCostUsd.toFixed(6)}`);
  lines.push(`- Tokens: ${report.totalTokensUsed}`);
  lines.push('');
  lines.push('| Case | Judge | Result | Duration | Tokens | Cost | Notes |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const r of report.perCase) {
    const status = r.pass ? 'PASS' : 'FAIL';
    const notes: string[] = [];
    if (r.budgetExceeded && r.budgetExceeded.length > 0) {
      notes.push(`budget: ${r.budgetExceeded.join('+')}`);
    }
    if (r.error) notes.push(`error: ${r.error}`);
    if (r.reasoning) notes.push(r.reasoning);
    lines.push(
      `| ${escapeMd(r.id)} | ${r.judgeKind} | ${status} | ${r.durationMs}ms | ${r.tokensUsed} | $${r.costUsd.toFixed(6)} | ${escapeMd(notes.join('; '))} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function caseFailureMessage(r: CaseResult): string {
  if (r.error !== undefined) return r.error;
  const parts: string[] = [];
  if (r.budgetExceeded && r.budgetExceeded.length > 0) {
    parts.push(`budget exceeded: ${r.budgetExceeded.join(', ')}`);
  }
  if (r.reasoning !== undefined) parts.push(r.reasoning);
  return parts.length > 0 ? parts.join('; ') : 'judge returned false';
}

export function reportToJUnit(report: EvalReport): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="${escapeXml(report.suite)}" tests="${report.total}" failures="${report.failed}" time="${(report.totalDurationMs / 1000).toFixed(3)}">`,
  );
  lines.push(
    `  <testsuite name="${escapeXml(report.suite)}" tests="${report.total}" failures="${report.failed}" time="${(report.totalDurationMs / 1000).toFixed(3)}" timestamp="${escapeXml(report.startedAt)}">`,
  );
  for (const r of report.perCase) {
    const time = (r.durationMs / 1000).toFixed(3);
    if (r.pass) {
      lines.push(
        `    <testcase classname="${escapeXml(report.suite)}" name="${escapeXml(r.id)}" time="${time}"/>`,
      );
    } else {
      const message = escapeXml(caseFailureMessage(r));
      lines.push(
        `    <testcase classname="${escapeXml(report.suite)}" name="${escapeXml(r.id)}" time="${time}">`,
      );
      lines.push(`      <failure message="${message}" type="EvalFailure">${message}</failure>`);
      lines.push('    </testcase>');
    }
  }
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return lines.join('\n');
}

const ANSI = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
} as const;

export function reportToConsole(report: EvalReport, color: boolean = true): string {
  const c = color ? ANSI : { reset: '', green: '', red: '', dim: '', bold: '' };
  const lines: string[] = [];
  lines.push(`${c.bold}=== Eval suite: ${report.suite} ===${c.reset}`);
  for (const r of report.perCase) {
    const tag = r.pass ? `${c.green}PASS${c.reset}` : `${c.red}FAIL${c.reset}`;
    lines.push(`  [${tag}] ${r.id} (${r.durationMs}ms, $${r.costUsd.toFixed(6)})`);
    if (!r.pass) {
      const detail = caseFailureMessage(r);
      lines.push(`         ${c.dim}${detail}${c.reset}`);
    }
  }
  lines.push('');
  lines.push(
    `Total: ${report.total}  ${c.green}Passed: ${report.passed}${c.reset}  ${c.red}Failed: ${report.failed}${c.reset}  Duration: ${report.totalDurationMs}ms  Cost: $${report.totalCostUsd.toFixed(6)}`,
  );
  return lines.join('\n');
}
