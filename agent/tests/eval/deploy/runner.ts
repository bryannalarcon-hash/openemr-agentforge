/**
 * agent/tests/eval/deploy/runner.ts
 *
 * Deploy eval entry point — `npm run eval:deploy`.
 *
 * Runs four probes against a live Railway deployment:
 *   1. health       — GET /health → 200
 *   2. ready        — GET /ready → 200
 *   3. audit-config — MySQL query for api_log_option=1 and enable_auditlog_encryption=1
 *   4. setup-locked — GET /setup.php → 403 (or 404)
 *
 * SKIPPED MODE (exit 0):
 *   If RAILWAY_URL is not set, all probes are skipped and the process exits 0.
 *   This is intentional so that feature-branch CI jobs (which have no deployed
 *   environment) pass without error. The eval only runs in earnest against
 *   staging/production via the post-merge pipeline.
 *
 * PASS MODE (exit 0):
 *   All probes return their expected status — deployment is healthy.
 *
 * FAIL MODE (exit 1):
 *   One or more probes fail — deployment is not ready. Each failure is printed
 *   to stderr with a remediation hint.
 *
 * ENVIRONMENT VARIABLES
 *   RAILWAY_URL          Base URL of the deployed agent service (required to run).
 *   OPENEMR_URL          Base URL of the OpenEMR service. Defaults to RAILWAY_URL.
 *                        Set separately if agent and openemr have different public domains.
 *   MYSQL_HOST           MySQL host for the audit-config probe.
 *   MYSQL_PORT           MySQL port (default: 3306).
 *   MYSQL_USER           MySQL user.
 *   MYSQL_PASSWORD       MySQL password.
 *   MYSQL_DATABASE       MySQL database name (default: openemr).
 *
 * AUDIT-CONFIG PROBE NOTE
 *   The audit-config probe requires MySQL credentials and the `mysql` CLI to be
 *   available in the environment. When these are not set, the probe is marked as
 *   SKIPPED (not FAILED) so that environments without direct DB access can still
 *   run the HTTP-only probes. Set all MYSQL_* vars for full coverage.
 */

import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ProbeStatus = 'PASS' | 'FAIL' | 'SKIP';

interface ProbeResult {
    name: string;
    status: ProbeStatus;
    message: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBES_DIR = path.resolve(__dirname, '../../../..', 'deploy/probes');

function log(msg: string): void {
    // eslint-disable-next-line no-console
    console.log(`[eval:deploy] ${msg}`);
}

function logError(msg: string): void {
    // eslint-disable-next-line no-console
    console.error(`[eval:deploy] ${msg}`);
}

/**
 * Run a shell probe script and capture its output.
 * Returns the exit code and stdout/stderr combined.
 */
function runProbeScript(script: string, env: NodeJS.ProcessEnv = {}): { code: number; output: string } {
    const scriptPath = path.join(PROBES_DIR, script);
    try {
        const output = execSync(`bash "${scriptPath}"`, {
            encoding: 'utf8',
            env: { ...process.env, ...env },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        return { code: 0, output: output.trim() };
    } catch (err: unknown) {
        const execError = err as { status?: number; stdout?: string; stderr?: string };
        const output = [execError.stdout ?? '', execError.stderr ?? ''].join('\n').trim();
        return { code: execError.status ?? 1, output };
    }
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

function probeHttp(name: string, url: string): ProbeResult {
    const { code, output } = runProbeScript(`${name}.sh`, { RAILWAY_URL: url });
    return {
        name,
        status: code === 0 ? 'PASS' : 'FAIL',
        message: output,
    };
}

function probeAuditConfig(): ProbeResult {
    const host = process.env['MYSQL_HOST'] ?? '';
    const user = process.env['MYSQL_USER'] ?? '';
    const password = process.env['MYSQL_PASSWORD'] ?? '';

    if (!host || !user || !password) {
        return {
            name: 'audit-config',
            status: 'SKIP',
            message:
                'MYSQL_HOST / MYSQL_USER / MYSQL_PASSWORD not set — ' +
                'skipping audit-config probe. Set these vars for full coverage.',
        };
    }

    const { code, output } = runProbeScript('audit-config.sh');
    return {
        name: 'audit-config',
        status: code === 0 ? 'PASS' : 'FAIL',
        message: output,
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
    const railwayUrl = process.env['RAILWAY_URL'] ?? '';
    const openemrUrl = process.env['OPENEMR_URL'] ?? railwayUrl;

    // ── Skipped mode ────────────────────────────────────────────────────────
    if (!railwayUrl) {
        log('skipped — set RAILWAY_URL to run deploy probes');
        process.exit(0);
    }

    log(`running against ${railwayUrl}`);
    if (openemrUrl !== railwayUrl) {
        log(`OpenEMR URL: ${openemrUrl}`);
    }

    const results: ProbeResult[] = [];

    // 1. Health check — agent /health → 200
    results.push(probeHttp('health', railwayUrl));

    // 2. Ready check — agent /ready → 200
    results.push(probeHttp('ready', railwayUrl));

    // 3. Audit config — MySQL globals table PHI-safe settings
    results.push(probeAuditConfig());

    // 4. setup.php locked — openemr /setup.php → 403
    results.push(probeHttp('setup-locked', openemrUrl));

    // ── Report ───────────────────────────────────────────────────────────────
    let passed = 0;
    let failed = 0;
    let skipped = 0;

    for (const result of results) {
        const label = result.name.padEnd(16);
        if (result.status === 'PASS') {
            log(`${label} PASS`);
            // Print the probe's own output indented for context.
            for (const line of result.message.split('\n')) {
                log(`               ${line}`);
            }
            passed++;
        } else if (result.status === 'SKIP') {
            log(`${label} SKIP  ${result.message}`);
            skipped++;
        } else {
            logError(`${label} FAIL`);
            for (const line of result.message.split('\n')) {
                logError(`               ${line}`);
            }
            failed++;
        }
    }

    const total = results.length;
    log('');
    log(`${passed}/${total} probes passed, ${failed} failed, ${skipped} skipped`);

    if (failed > 0) {
        logError('Deploy eval FAILED — see failures above.');
        process.exit(1);
    }

    log('Deploy eval PASSED.');
    process.exit(0);
}

main();
