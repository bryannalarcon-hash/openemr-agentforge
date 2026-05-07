// W2 review component — split-pane PDF + editable form with confidence
// pills and three-way outcome buttons. Mounts both as the standalone
// review.php page and (Wave 2) as a modal overlay inside the chat panel.
//
// Boot data is supplied via window.__W2_REVIEW_BOOT__:
//   { pending_id, document_id, patient_id, doc_type, status,
//     extraction_json, edited_json, conversation_id, document_url }
//
// Outcomes:
//   accept_db    — POST /review.php?action=accept_db with edited JSON
//                  (Wave 2: persists rows via OpenEMR services)
//   accept_conv  — POST with action=accept_session — agent /extraction/session
//                  (Wave 2)
//   deny         — POST with action=deny
//
// Wave 1 scope: render the UI from boot data, allow editing, and POST
// outcome with the edited JSON; server handlers are stubs that 200.

const root = document.getElementById('w2-review-root');
if (!root) {
    throw new Error('w2-review: missing #w2-review-root');
}

const boot = window.__W2_REVIEW_BOOT__ || {};

function confidencePillClass(value) {
    if (typeof value !== 'number') return 'empty';
    if (value >= 0.9) return 'high';
    if (value >= 0.7) return 'med';
    return 'low';
}

function confidencePillText(value) {
    if (typeof value !== 'number') return '—';
    return `${Math.round(value * 100)}%`;
}

/** Empty-template scaffolds per doc type. Rendered when there's no
 *  extraction yet (Wave 1 ships without VLM wired up at upload time, so
 *  every fresh upload starts here). The user can fill the fields in by
 *  hand and Accept-DB / Accept-Conv writes them through. */
function emptyTemplateFor(docType) {
    if (docType === 'lab_pdf') {
        return {
            schema_version: 'lab_pdf.v1',
            fields: [
                {
                    test_name: '',
                    value: '',
                    unit: '',
                    abnormal_flag: '',
                    collection_date: '',
                    citation: { source_type: 'document', source_id: '', page_or_section: '', field_or_chunk_id: '', quote_or_value: '' },
                    extraction_confidence: 0,
                },
            ],
            validation_errors: [],
        };
    }
    if (docType === 'intake_form') {
        return {
            schema_version: 'intake_form.v1',
            demographics: { name: '', dob: '', sex: '' },
            chief_concern: '',
            current_medications: [{ name: '' }],
            allergies: [{ substance: '' }],
            family_history: '',
            citation: { source_type: 'document', source_id: '', page_or_section: '', field_or_chunk_id: '', quote_or_value: '' },
            extraction_confidence: 0,
            validation_errors: [],
        };
    }
    if (docType === 'medication_list') {
        return {
            schema_version: 'medication_list.v1',
            medications: [
                {
                    name: '',
                    dose: '',
                    frequency: '',
                    citation: { source_type: 'document', source_id: '', page_or_section: '', field_or_chunk_id: '', quote_or_value: '' },
                    extraction_confidence: 0,
                },
            ],
            validation_errors: [],
        };
    }
    return null;
}

/** Walk the extraction JSON and produce flat rows for the editable form.
 *  Each row: { path, label, value, citation?, confidence? }.
 *  Path uses JSON-pointer-ish dot notation so edits round-trip back. */
function flattenExtraction(docType, data) {
    const rows = [];
    if (!data || typeof data !== 'object') return rows;
    // Per-test confidence flows to EVERY field of that test (per user
    // request: "The percentage confidence continues to be next to each
    // schema field"). Each test row has one extraction_confidence; we
    // attach it to all of that test's flattened sub-fields.
    if (docType === 'lab_pdf' && Array.isArray(data.fields)) {
        data.fields.forEach((f, i) => {
            const c = f.citation;
            const conf = f.extraction_confidence;
            rows.push({ path: `fields.${i}.test_name`, label: `[${i + 1}] test_name`, value: f.test_name ?? '', citation: c, confidence: conf });
            rows.push({ path: `fields.${i}.value`, label: 'value', value: String(f.value ?? ''), citation: c, confidence: conf });
            rows.push({ path: `fields.${i}.unit`, label: 'unit', value: f.unit ?? '', citation: c, confidence: conf });
            rows.push({ path: `fields.${i}.abnormal_flag`, label: 'abnormal_flag', value: f.abnormal_flag ?? '', citation: c, confidence: conf });
            rows.push({ path: `fields.${i}.collection_date`, label: 'collection_date', value: f.collection_date ?? '', citation: c, confidence: conf });
        });
    } else if (docType === 'intake_form') {
        const c = data.citation;
        const conf = data.extraction_confidence;
        rows.push({ path: 'demographics.name', label: 'name', value: data.demographics?.name ?? '', citation: c, confidence: conf });
        rows.push({ path: 'demographics.dob', label: 'dob', value: data.demographics?.dob ?? '', citation: c, confidence: conf });
        rows.push({ path: 'demographics.sex', label: 'sex', value: data.demographics?.sex ?? '', citation: c, confidence: conf });
        rows.push({ path: 'chief_concern', label: 'chief_concern', value: data.chief_concern ?? '', citation: c, confidence: conf });
        (data.current_medications || []).forEach((m, i) => {
            rows.push({ path: `current_medications.${i}.name`, label: `med[${i + 1}] name`, value: m.name ?? '', citation: c, confidence: conf });
        });
        (data.allergies || []).forEach((a, i) => {
            rows.push({ path: `allergies.${i}.substance`, label: `allergy[${i + 1}] substance`, value: a.substance ?? '', citation: c, confidence: conf });
        });
        rows.push({ path: 'family_history', label: 'family_history', value: data.family_history ?? '', citation: c, confidence: conf });
    } else if (docType === 'medication_list' && Array.isArray(data.medications)) {
        data.medications.forEach((m, i) => {
            const c = m.citation;
            const conf = m.extraction_confidence;
            rows.push({ path: `medications.${i}.name`, label: `[${i + 1}] name`, value: m.name ?? '', citation: c, confidence: conf });
            rows.push({ path: `medications.${i}.dose`, label: 'dose', value: m.dose ?? '', citation: c, confidence: conf });
            rows.push({ path: `medications.${i}.frequency`, label: 'frequency', value: m.frequency ?? '', citation: c, confidence: conf });
        });
    }
    return rows;
}

/** Append an empty row to the right collection on the working extraction.
 *  Mutates `working` in place. */
function addEmptyRow(docType, working) {
    if (!working || typeof working !== 'object') return;
    if (docType === 'lab_pdf') {
        if (!Array.isArray(working.fields)) working.fields = [];
        working.fields.push({
            test_name: '',
            value: '',
            unit: '',
            abnormal_flag: '',
            collection_date: '',
            citation: { source_type: 'document', source_id: '', page_or_section: '', field_or_chunk_id: '', quote_or_value: '' },
            extraction_confidence: 0,
        });
    } else if (docType === 'medication_list') {
        if (!Array.isArray(working.medications)) working.medications = [];
        working.medications.push({
            name: '',
            dose: '',
            frequency: '',
            citation: { source_type: 'document', source_id: '', page_or_section: '', field_or_chunk_id: '', quote_or_value: '' },
            extraction_confidence: 0,
        });
    } else if (docType === 'intake_form') {
        // intake_form is mostly singletons; the only collections are
        // current_medications + allergies.
        if (!Array.isArray(working.current_medications)) working.current_medications = [];
        working.current_medications.push({ name: '' });
    }
}

/** Build the "+ Add another …" button. Returns null for doc types where
 *  appending another row makes no sense (we don't currently have any —
 *  intake_form has nested collections we always expose). */
function makeAddRowButton(docType, working, onAdd) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'add-row';
    btn.setAttribute('data-testid', 'w2-add-row');
    btn.textContent = docType === 'lab_pdf'
        ? '+ Add another test'
        : docType === 'medication_list'
            ? '+ Add another medication'
            : '+ Add another medication';
    btn.addEventListener('click', () => {
        addEmptyRow(docType, working);
        onAdd();
    });
    return btn;
}

function setByPath(obj, path, value) {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        const nextKey = parts[i + 1];
        const isIndex = /^\d+$/.test(nextKey);
        if (cur[key] === undefined || cur[key] === null) {
            cur[key] = isIndex ? [] : {};
        }
        cur = cur[key];
    }
    cur[parts[parts.length - 1]] = value;
}

function highlightBbox(citation) {
    // Wave 2 hooks pdf.js bbox annotations. Wave 1: scroll the iframe to
    // the page hinted in the citation.
    const frame = document.getElementById('w2-pdf-frame');
    if (frame && citation && citation.page_or_section) {
        const m = /p\.?\s*(\d+)/i.exec(citation.page_or_section);
        if (m) {
            const page = m[1];
            frame.src = (boot.document_url || '') + '#page=' + page;
        }
    }
}

/** Render per-citation bbox overlays inside the left pane.
 *  Coordinates assume letter-size PDF page (612×792 pt). The visual
 *  overlay layer is sibling to the iframe at top:0/left:0/100% × 100%,
 *  so each .bbox-overlay is absolutely positioned by percentage of the
 *  pane's area. Approximate visual alignment is acceptable for v1; a
 *  proper pdf.js canvas integration is staged as TODO. */
function renderBboxOverlays(left, extraction, docType) {
    if (!extraction || typeof extraction !== 'object') return;
    const layer = document.createElement('div');
    layer.className = 'bbox-overlay-layer';
    layer.setAttribute('aria-hidden', 'true');
    const PAGE_W = 612;
    const PAGE_H = 792;
    const seen = [];
    const collect = (cit, label) => {
        if (!cit || !Array.isArray(cit.bbox) || cit.bbox.length < 4) return;
        const [x0, y0, x1, y1] = cit.bbox;
        const w = Math.max(1, x1 - x0);
        const h = Math.max(1, y1 - y0);
        // Skip "covers the whole page" bboxes (would just paint the
        // overlay layer end-to-end and visually replicate bug #7's
        // "pink box across the entire pdf" symptom).
        if (w / PAGE_W > 0.9 && h / PAGE_H > 0.9) return;
        seen.push({ x0, y0, w, h, label });
    };
    if (docType === 'lab_pdf' && Array.isArray(extraction.fields)) {
        extraction.fields.forEach((f, i) => collect(f.citation, f.test_name || `field ${i + 1}`));
    } else if (docType === 'medication_list' && Array.isArray(extraction.medications)) {
        extraction.medications.forEach((m, i) => collect(m.citation, m.name || `med ${i + 1}`));
    } else if (docType === 'intake_form') {
        collect(extraction.citation, 'intake');
    }
    if (seen.length === 0) return;
    seen.forEach(({ x0, y0, w, h, label }) => {
        const ov = document.createElement('div');
        ov.className = 'bbox-overlay';
        ov.style.left = `${(x0 / PAGE_W) * 100}%`;
        ov.style.top = `${(y0 / PAGE_H) * 100}%`;
        ov.style.width = `${(w / PAGE_W) * 100}%`;
        ov.style.height = `${(h / PAGE_H) * 100}%`;
        ov.title = label;
        layer.appendChild(ov);
    });
    left.appendChild(layer);
}

function render() {
    const left = document.createElement('section');
    left.className = 'pane left';
    if (boot.document_url) {
        // Use <embed> + Content-Type=application/pdf URL params. <iframe>
        // worked in some browsers but Chromium leaves contentDocument.body
        // empty (0 bytes), causing the user's "blank/pink left pane"
        // symptom. <embed type="application/pdf"> reliably triggers the
        // browser's native PDF viewer and renders inline. Keep the
        // #w2-pdf-frame id so existing tests + bbox overlay positioning
        // still target the same element.
        const embed = document.createElement('embed');
        embed.id = 'w2-pdf-frame';
        embed.className = 'pdf-frame';
        embed.setAttribute('type', 'application/pdf');
        // The src needs the controller.php URL with as_file=true so the
        // server emits Content-Type: application/pdf rather than the
        // inline-viewer HTML wrapper (which produced the blank pane).
        // boot.document_url uses as_file=false; we rebuild here.
        const inlineSrc = String(boot.document_url || '')
            .replace(/&as_file=(true|false)/, '&as_file=true')
            .replace(/&original_file=(true|false)/, '&original_file=true');
        embed.setAttribute('src', inlineSrc);
        left.appendChild(embed);
    } else {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No document URL — preview unavailable.';
        left.appendChild(empty);
    }

    const right = document.createElement('section');
    right.className = 'pane right';
    const heading = document.createElement('h2');
    // Prefer the uploaded filename — that's the artifact the user
    // recognizes. Fall back to doc_type then to 'document' for
    // backward compatibility with older boot payloads that didn't
    // carry document_name.
    const headingText = boot.document_name || boot.doc_type || 'document';
    heading.textContent = `Review: ${headingText}`;
    if (boot.document_name) heading.title = boot.document_name; // full name on hover
    right.appendChild(heading);

    // Fall back to an empty template when there's no extraction yet —
    // the user can manually enter rows + accept. Without this, Wave 1
    // uploads (no VLM call wired) would render an empty modal and the
    // user reported "no editable fields above the buttons".
    const data = boot.edited_json
        || boot.extraction_json
        || emptyTemplateFor(boot.doc_type)
        || null;
    const rows = flattenExtraction(boot.doc_type, data);

    // tier='stub' banner. When the agent's X-Extract-Mode override
    // fires (gated on EXTRACT_TEST_OVERRIDE=allow), the response is
    // canned hand-authored data — not a real VLM extraction. We
    // surface a red callout so a clinician reviewing this row never
    // mistakes the fixture for clinical truth. Production deploys
    // never set the override flag (main.ts refuses to start when
    // AGENT_DEPLOYMENT=prod && EXTRACT_TEST_OVERRIDE=allow), so this
    // banner is impossible to see in real traffic.
    if (boot.extraction_tier === 'stub') {
        const stubBanner = document.createElement('div');
        stubBanner.className = 'stub-fixture-banner';
        stubBanner.setAttribute('data-testid', 'stub-fixture-banner');
        stubBanner.setAttribute('role', 'alert');
        const strong = document.createElement('strong');
        strong.textContent = 'Test fixture data — not a real extraction.';
        stubBanner.appendChild(strong);
        const detail = document.createElement('span');
        detail.textContent =
            ' This row was produced by the X-Extract-Mode: stub override (CI/test path). '
            + 'Do not accept these values into the chart.';
        stubBanner.appendChild(detail);
        right.appendChild(stubBanner);
    }

    // Patient-name mismatch banner. The VLM extracts patient_name_on_document
    // (or demographics.name for intake forms); if it differs from the
    // active chart's name, surface a yellow disclaimer so the clinician
    // doesn't accidentally accept Bravo's labs into Alpha's chart.
    {
        const nameOnDoc = (() => {
            if (!data || typeof data !== 'object') return '';
            if (typeof data.patient_name_on_document === 'string'
                && data.patient_name_on_document.trim().length > 0) {
                return String(data.patient_name_on_document).trim();
            }
            if (data.demographics
                && typeof data.demographics.name === 'string'
                && data.demographics.name.trim().length > 0) {
                return String(data.demographics.name).trim();
            }
            return '';
        })();
        const activeName = String(boot.active_patient_name || '').trim();
        const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const matches = (a, b) => {
            if (a === '' || b === '') return true; // can't compare; don't warn
            const na = normalize(a);
            const nb = normalize(b);
            if (na === nb) return true;
            const ta = new Set(na.split(' ').filter(Boolean));
            const tb = new Set(nb.split(' ').filter(Boolean));
            // Allow last-name-only or first-last hits (handles "John Doe"
            // vs "Doe, John" and middle-initial drift) — require at least
            // one shared >2-char token to count as a match.
            for (const t of ta) {
                if (t.length > 2 && tb.has(t)) return true;
            }
            return false;
        };
        if (nameOnDoc !== '' && activeName !== '' && !matches(nameOnDoc, activeName)) {
            const banner = document.createElement('div');
            banner.className = 'patient-mismatch-banner';
            banner.setAttribute('data-testid', 'patient-mismatch-banner');
            banner.setAttribute('role', 'alert');
            banner.innerHTML = '';
            const strong = document.createElement('strong');
            strong.textContent = 'Patient mismatch — review before accepting.';
            banner.appendChild(strong);
            const detail = document.createElement('span');
            detail.textContent = ` Document is for "${nameOnDoc}", but the open chart is "${activeName}". `
                + 'The patient’s name will not be changed if you Accept; only DOB and sex are updated from intake forms.';
            banner.appendChild(detail);
            right.appendChild(banner);
        }
    }

    // Duplicate-upload banner. Same shape as patient-mismatch above —
    // yellow, role=alert, strong heading + detail text. boot.dup_check
    // is refreshed by review.php on modal open (server-side hash
    // lookup), so it stays accurate even if the modal is reopened
    // later from the multi-upload queue. The banner is purely
    // advisory; the user can still Accept (legitimate scenarios:
    // fixed re-upload, or re-importing for a different timeframe).
    {
        const dupFile = (boot.dup_check && boot.dup_check.file) || null;
        if (dupFile && (dupFile.document_id || dupFile.name)) {
            const banner = document.createElement('div');
            banner.className = 'dup-warning-banner';
            banner.setAttribute('data-testid', 'dup-warning-banner');
            banner.setAttribute('role', 'alert');
            banner.innerHTML = '';
            const strong = document.createElement('strong');
            strong.textContent = 'Possible duplicate — already imported.';
            banner.appendChild(strong);
            const detail = document.createElement('span');
            const priorName = String(dupFile.name || '').trim();
            const priorDate = String(dupFile.date || '').slice(0, 10);
            const priorId = String(dupFile.document_id || '').trim();
            const dateClause = priorDate ? ` on ${priorDate}` : '';
            const idClause = priorId ? ` (id ${priorId})` : '';
            const nameClause = priorName ? `“${priorName}”` : 'a previously imported file';
            detail.textContent = ` This file matches ${nameClause}${dateClause}${idClause} ` +
                'in this patient’s chart. Accepting will create a second copy — review carefully before saving.';
            banner.appendChild(detail);
            right.appendChild(banner);
        }
    }

    // Always render the action buttons. When there are no extracted fields
    // yet (fresh upload, extraction pending or denied at source), the
    // user can still pick Deny — and that's the meaningful path. With
    // fields present, they get the editable form on top.
    {
        // Editable form. Working copy is a deep clone of the boot JSON.
        const working = data ? JSON.parse(JSON.stringify(data)) : {};
        if (rows.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'empty-state';
            empty.textContent = data
                ? 'No fields extracted from this document.'
                : 'Extraction is pending or unavailable. You can Deny to discard, or close this modal and try again.';
            right.appendChild(empty);
        }
        // Render-rows helper. Bug #6 (d): NO per-row "go to source"
        // button on the review screen. The link-to-source affordance
        // belongs in the chat after the LLM answer (citation chips →
        // openCitationModal in panel.js). Reviewing here is for editing
        // values, not navigating the source PDF.
        const renderRow = (row) => {
            const r = document.createElement('div');
            r.className = 'field-row';

            const lbl = document.createElement('label');
            lbl.textContent = row.label;
            r.appendChild(lbl);

            const inp = document.createElement('input');
            inp.type = 'text';
            inp.value = row.value;
            inp.setAttribute('data-path', row.path);
            inp.addEventListener('input', () => setByPath(working, row.path, inp.value));
            r.appendChild(inp);

            const pill = document.createElement('span');
            const klass = confidencePillClass(row.confidence);
            pill.className = `conf-pill ${klass}`;
            pill.textContent = confidencePillText(row.confidence);
            r.appendChild(pill);

            return r;
        };
        rows.forEach((row) => right.appendChild(renderRow(row)));

        // Bug #6 (c): a lab PDF can contain MULTIPLE tests, an intake
        // can list MULTIPLE meds/allergies. Surface an Add button per
        // doc-type-supported collection so the user can grow the form
        // without needing extraction.
        const addAnotherButton = makeAddRowButton(boot.doc_type, working, () => {
            // Re-flatten + re-render the form pane only (left iframe stays).
            // The simplest approach: replace the whole right pane.
            const refreshed = flattenExtraction(boot.doc_type, working);
            // Drop everything except the heading + we'll re-add rows + add-button + actions.
            while (right.childNodes.length > 1) right.removeChild(right.lastChild);
            refreshed.forEach((row) => right.appendChild(renderRow(row)));
            // Re-append the add button + actions (we need to recreate
            // them so closures see the latest `working`).
            const newAdd = makeAddRowButton(boot.doc_type, working, () => addAnotherButton.click());
            if (newAdd) right.appendChild(newAdd);
            right.appendChild(actions);
        });
        if (addAnotherButton) right.appendChild(addAnotherButton);

        const actions = document.createElement('div');
        actions.className = 'actions';
        const post = async (action) => {
            const formData = new FormData();
            formData.append('pending_id', String(boot.pending_id || ''));
            formData.append('action', action);
            formData.append('edited_json', JSON.stringify(working));
            if (boot.conversation_id) {
                formData.append('conversation_id', String(boot.conversation_id));
            }
            let status = 0;
            let body = '';
            try {
                const r = await fetch('review.php?submit=1', {
                    method: 'POST',
                    body: formData,
                    credentials: 'same-origin',
                });
                status = r.status;
                // Consume the body INSIDE the iframe BEFORE posting the
                // close message. If we let the parent close the modal
                // first, the iframe detaches and external (Playwright)
                // observers can't read response.text() any more — Chrome
                // GCs the resource. Capturing here and passing through
                // postMessage makes the body available to listeners that
                // can't read the network response themselves.
                body = await r.text();
            } catch (err) {
                body = String(err && err.message ? err.message : err);
            }
            // Carry through the doc identity so the parent window can
            // render a clickable doc card on accept_session (Bug #9).
            const detail = {
                action,
                status,
                body,
                pending_id: boot.pending_id ?? null,
                document_id: boot.document_id ?? '',
                document_url: boot.document_url ?? '',
                document_name: boot.document_name ?? '',
                doc_type: boot.doc_type ?? '',
                conversation_id: boot.conversation_id ?? '',
            };
            window.dispatchEvent(new CustomEvent('w2-review-outcome', { detail }));
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'w2-review-outcome', ...detail }, '*');
            }
        };

        const acceptDb = document.createElement('button');
        acceptDb.className = 'action accept-db';
        acceptDb.textContent = 'Accept (write to chart)';
        acceptDb.addEventListener('click', () => post('accept_db'));
        actions.appendChild(acceptDb);

        const acceptConv = document.createElement('button');
        acceptConv.className = 'action accept-conv';
        acceptConv.textContent = 'Accept for conversation';
        acceptConv.disabled = !boot.conversation_id;
        acceptConv.title = boot.conversation_id ? '' : 'Only available when uploaded inside a chat';
        acceptConv.addEventListener('click', () => post('accept_session'));
        actions.appendChild(acceptConv);

        const deny = document.createElement('button');
        deny.className = 'action deny';
        deny.textContent = 'Deny';
        deny.addEventListener('click', () => post('deny'));
        actions.appendChild(deny);

        right.appendChild(actions);
    }

    // Render per-citation bbox overlays on the left pane. Uses the
    // working extraction (post-edit), so when the user clicks "+ Add
    // another test" the bbox layer re-renders on next render() pass.
    // For Wave 1 we render once per render() invocation.
    renderBboxOverlays(left, data, boot.doc_type);

    root.replaceChildren(left, right);
}

render();
