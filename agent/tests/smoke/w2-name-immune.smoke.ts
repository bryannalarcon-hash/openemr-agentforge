/**
 * W2 — patient identity is immune to intake_form accept_db.
 *
 * Locks in: an intake_form whose extracted demographics.name does NOT
 * match the open chart MUST NOT overwrite patient_data.fname/mname/
 * lname when the user clicks Accept (write to chart). DOB and sex are
 * still upserted (form-derived data, not identity).
 *
 * The mismatch banner in review.js must also call out this behavior so
 * the clinician knows what Accept will and won't do.
 *
 * Coverage:
 *   1. Pin pid=2 (Robert J. Kowalski). Stub intake_form fixture has
 *      demographics.name='Sample Patient' — guaranteed mismatch.
 *   2. Capture original patient_data demographics via seed read mode.
 *   3. Upload intake_form, accept_db.
 *   4. Re-read patient_data — fname/mname/lname must equal the captured
 *      originals. DOB / sex may have changed (those are form data).
 *   5. Banner copy in review.js source must mention that the patient's
 *      name will not be changed on Accept.
 *   6. Teardown: write the captured demographics back so the seeded
 *      chart isn't permanently dirtied.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
// pid=2 is Robert J. Kowalski in dev-easy seed data — the stub intake
// fixture is hand-authored as "Sample Patient" so this pid is guaranteed
// to mismatch and exercise the banner + writer paths.
const SEED_PATIENT_PID = 2;

const SEED_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-seed.php';
const UPLOAD_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';
const REVIEW_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?submit=1';
const CLEANUP_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';

const MINIMAL_PDF = [
    '%PDF-1.1',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 300 144] >> endobj',
    'xref',
    '0 4',
    '0000000000 65535 f',
    '0000000018 00000 n',
    '0000000077 00000 n',
    '0000000139 00000 n',
    'trailer << /Size 4 /Root 1 0 R >>',
    'startxref',
    '232',
    '%%EOF',
    '',
].join('\n');

interface Demographics {
    pid: number;
    fname: string;
    mname: string;
    lname: string;
    DOB: string;
    sex: string;
}

function uniquePrefix(): string {
    return `w2-name-immune-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
}

async function setSessionPid(page: Page, pid: number): Promise<void> {
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${pid}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
}

async function readDemographics(page: Page, pid: number): Promise<Demographics> {
    const resp = await page.request.post(SEED_URL, {
        headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
        data: JSON.stringify({ mode: 'read_demographics', patient_id: pid }),
    });
    expect(resp.status(), `read_demographics HTTP ${resp.status()}: ${await resp.text()}`).toBe(200);
    const body = await resp.json() as { status: string; demographics?: Demographics };
    expect(body.status).toBe('ok');
    expect(body.demographics, 'read_demographics must return a row').toBeTruthy();
    return body.demographics!;
}

async function writeDemographics(page: Page, demo: Demographics): Promise<void> {
    const resp = await page.request.post(SEED_URL, {
        headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
        data: JSON.stringify({
            mode: 'write_demographics',
            patient_id: demo.pid,
            fname: demo.fname, mname: demo.mname, lname: demo.lname,
            DOB: demo.DOB, sex: demo.sex,
        }),
    });
    expect(resp.status(), `write_demographics HTTP ${resp.status()}: ${await resp.text()}`).toBe(200);
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) return;
    await page.request.post(CLEANUP_URL, {
        headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
        data: JSON.stringify({ filename_prefix: prefix }),
    });
}

test('name-immune: intake_form accept_db never overwrites patient_data.fname/mname/lname', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, SEED_PATIENT_PID);

    // tab.php injects __COPILOT_CSRF_TOKEN__ into the panel context.
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', {
        waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });
    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });

    const original = await readDemographics(page, SEED_PATIENT_PID);
    // Sanity: the stub fixture name "Sample Patient" really differs from
    // the seeded chart name. If the seed data ever changes to also be
    // "Sample Patient", this test silently stops exercising the mismatch
    // path — fail loudly instead.
    const stubName = 'Sample Patient';
    expect(`${original.fname} ${original.lname}`.trim().toLowerCase(),
        `pid=${SEED_PATIENT_PID} must NOT be named "${stubName}" — pick a different seed pid for this test`)
        .not.toBe(stubName.toLowerCase());

    try {
        const uploadResp = await page.request.post(UPLOAD_URL, {
            headers: {
                'X-CSRF-Token': csrf,
                'X-W2-Extract-Mode': 'stub',
                'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            },
            multipart: {
                csrf_token_form: csrf,
                patient_id: String(SEED_PATIENT_PID),
                doc_type: 'intake_form',
                file: { name: `${prefix}-intake.pdf`, mimeType: 'application/pdf', buffer: Buffer.from(MINIMAL_PDF) },
            },
        });
        const uploadJson = await uploadResp.json() as {
            status: string;
            data?: { pending_id?: number };
        };
        expect(uploadJson.status, `upload must succeed: ${JSON.stringify(uploadJson)}`).toBe('ok');
        const pendingId = uploadJson.data?.pending_id;
        expect(pendingId).toBeTruthy();

        const submitResp = await page.request.post(REVIEW_URL, {
            form: { pending_id: String(pendingId), action: 'accept_db' },
        });
        const submitJson = await submitResp.json() as {
            status: string;
            accept_db?: { ok?: boolean; reason?: string; demographics_updated?: number };
        };
        expect(submitJson.status).toBe('ok');
        expect(submitJson.accept_db?.ok,
            `accept_db must succeed. reason=${submitJson.accept_db?.reason ?? '(none)'}`)
            .toBe(true);

        const after = await readDemographics(page, SEED_PATIENT_PID);

        // Identity fields must be untouched.
        expect(after.fname,
            `fname must equal pre-accept value "${original.fname}", not the document's "Sample"`)
            .toBe(original.fname);
        expect(after.mname,
            `mname must equal pre-accept value "${original.mname}"`)
            .toBe(original.mname);
        expect(after.lname,
            `lname must equal pre-accept value "${original.lname}", not the document's "Patient"`)
            .toBe(original.lname);

        // demographics_updated counts the SET fields the writer applied. With
        // the name fields removed the count covers DOB + sex only (2). Today
        // (pre-fix) the count is 4: fname + lname + DOB + sex.
        expect(submitJson.accept_db?.demographics_updated,
            `writer must only touch DOB+sex (2 fields), not name fields. count=${submitJson.accept_db?.demographics_updated}`)
            .toBe(2);
    } finally {
        // Restore the chart's identity + DOB/sex regardless of how the
        // test exited so subsequent runs see a clean seed.
        await writeDemographics(page, original);
        await cleanupByPrefix(page, prefix);
    }
});

test('name-immune: review.js mismatch banner mentions the name will not be changed', async () => {
    // Source-level structural assertion — cheaper than booting the iframe
    // and follows the citation-chip.test.ts pattern. The mismatch banner
    // is rendered by review.js when patient_name_on_document differs
    // from the open chart name. The new copy must tell the clinician
    // that Accept won't overwrite the chart's name.
    const reviewJsPath = join(
        process.cwd(),
        '..',
        'interface/modules/custom_modules/oe-module-clinical-copilot/public/review/review.js',
    );
    const src = readFileSync(reviewJsPath, 'utf8');
    // Banner block lives between the className assignment and the
    // append. Pull a window so we can search both the strong and detail
    // text together.
    const bannerStart = src.indexOf("'patient-mismatch-banner'");
    expect(bannerStart, 'patient-mismatch-banner block must exist in review.js').toBeGreaterThan(0);
    const bannerEnd = src.indexOf("right.appendChild(banner);", bannerStart);
    expect(bannerEnd, 'banner append must follow').toBeGreaterThan(bannerStart);
    const bannerBlock = src.slice(bannerStart, bannerEnd);
    expect(bannerBlock,
        'banner copy must tell the clinician that Accept will not change the chart\'s name. ' +
        'Today the banner only warns about the mismatch — extend the detail text.')
        .toMatch(/name will not be changed|patient.?s name|will not (overwrite|update|change)/i);
});
