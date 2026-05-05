/**
 * HTTP route tests for /extract and /extraction/session.
 *
 * Inner tests — drive the routes via supertest with stubbed deps so no
 * real Anthropic/Voyage/Cohere/Postgres is touched.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';
import RedisMock from 'ioredis-mock';
import type { Redis as IORedisInstance } from 'ioredis';
import request from 'supertest';

import { buildExtractRoutes } from '../../../src/http/routes/extract.ts';
import { buildExtractionSessionRoutes } from '../../../src/http/routes/extraction-session.ts';
import { buildExtractionSessionStore } from '../../../src/extraction/session-store.ts';
import { buildStubPdfExtractor } from '../../../src/extraction/pdf-extractor.ts';
import { patientId as makePatientId, userId as makeUserId } from '../../../src/types/ids.ts';

function pdfB64(): string {
    // Any non-empty bytes — the stub extractor doesn't actually decode the
    // PDF. Tests that assert real Anthropic shape live in the smoke suite.
    return Buffer.from('%PDF-1.1\n%%EOF\n').toString('base64');
}

function makeApp(opts: { withPrincipal?: { userId: string; patientId?: string } }) {
    const app = express();
    if (opts.withPrincipal) {
        const principal = opts.withPrincipal;
        app.use((req, _res, next) => {
            // Mirror buildAuthMiddleware: production sets req.locals.auth
            // with branded ids. The route reads it via requirePrincipal().
            req.locals = {
                ...(req.locals ?? {}),
                auth: principal.patientId !== undefined
                    ? { userId: makeUserId(principal.userId), patientId: makePatientId(principal.patientId) }
                    : { userId: makeUserId(principal.userId) },
            };
            next();
        });
    }
    app.use(
        buildExtractRoutes({
            extractor: buildStubPdfExtractor(),
            defaultSiteId: 'default',
        }),
    );
    return app;
}

test('POST /extract: 401 when no principal on request', async () => {
    const app = makeApp({});
    const res = await request(app)
        .post('/extract')
        .send({ patient_id: '7', document_id: 'd1', doc_type: 'lab_pdf', file_bytes_base64: pdfB64() });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'unauthenticated');
});

test('POST /extract: 400 on invalid input (missing bytes)', async () => {
    const app = makeApp({ withPrincipal: { userId: 'u1', patientId: '7' } });
    const res = await request(app)
        .post('/extract')
        .send({ patient_id: '7', document_id: 'd1', doc_type: 'lab_pdf' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_input');
});

test('POST /extract: 400 on invalid doc_type', async () => {
    const app = makeApp({ withPrincipal: { userId: 'u1', patientId: '7' } });
    const res = await request(app)
        .post('/extract')
        .send({ patient_id: '7', document_id: 'd1', doc_type: 'not_a_type', file_bytes_base64: pdfB64() });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_input');
});

test('POST /extract: 403 on patient mismatch', async () => {
    const app = makeApp({ withPrincipal: { userId: 'u1', patientId: '99' } });
    const res = await request(app)
        .post('/extract')
        .send({ patient_id: '7', document_id: 'd1', doc_type: 'lab_pdf', file_bytes_base64: pdfB64() });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'patient_mismatch');
});

test('POST /extract: 200 happy path returns multi-row extraction', async () => {
    const app = makeApp({ withPrincipal: { userId: 'u1', patientId: '7' } });
    const res = await request(app)
        .post('/extract')
        .send({ patient_id: '7', document_id: 'd1', doc_type: 'lab_pdf', file_bytes_base64: pdfB64() });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.data.doc_type, 'lab_pdf');
    assert.ok(Array.isArray(res.body.data.extraction_json.fields));
    assert.ok(res.body.data.extraction_json.fields.length >= 2,
        'stub extractor must return multi-row output (review modal would otherwise show one big block)');
});

function buildSessionApp(redis: IORedisInstance) {
    const app = express();
    app.use(express.json());
    const sessionStore = buildExtractionSessionStore({ redis, ttlSec: 60 });
    app.use(buildExtractionSessionRoutes({ sessionStore }));
    return { app, sessionStore };
}

test('POST /extraction/session: 400 on invalid body', async () => {
    const { app } = buildSessionApp(new RedisMock() as unknown as IORedisInstance);
    const res = await request(app).post('/extraction/session').send({});
    assert.equal(res.status, 400);
});

test('POST /extraction/session: 400 on schema-invalid extraction', async () => {
    const { app } = buildSessionApp(new RedisMock() as unknown as IORedisInstance);
    const res = await request(app).post('/extraction/session').send({
        conversation_id: 'c1',
        document_id: 'd1',
        doc_type: 'lab_pdf',
        extraction_json: { schema_version: 'lab_pdf.v1' /* missing fields[] */ },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'schema_invalid');
});

test('POST /extraction/session: 200 + persisted to Redis on valid input', async () => {
    const redis = new RedisMock() as unknown as IORedisInstance;
    const { app, sessionStore } = buildSessionApp(redis);
    const valid = {
        schema_version: 'lab_pdf.v1',
        fields: [
            {
                test_name: 'A1c',
                value: 7.4,
                unit: '%',
                abnormal_flag: 'high',
                collection_date: '2026-04-22',
                citation: {
                    source_type: 'document',
                    source_id: 'd1',
                    page_or_section: 'p.1',
                    field_or_chunk_id: 'r1',
                    quote_or_value: '7.4',
                },
                extraction_confidence: 0.9,
            },
        ],
        validation_errors: [],
    };
    const res = await request(app).post('/extraction/session').send({
        conversation_id: 'c1',
        document_id: 'd1',
        doc_type: 'lab_pdf',
        extraction_json: valid,
        human_reviewed: true,
    });
    assert.equal(res.status, 200);
    const got = await sessionStore.get({ conversationId: 'c1', documentId: 'd1' });
    assert.ok(got);
    assert.equal(got?.docType, 'lab_pdf');
    assert.equal(got?.humanReviewed, true);
});
