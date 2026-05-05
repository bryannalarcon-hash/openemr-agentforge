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
    if (docType === 'lab_pdf' && Array.isArray(data.fields)) {
        data.fields.forEach((f, i) => {
            rows.push({
                path: `fields.${i}.test_name`,
                label: `[${i + 1}] test_name`,
                value: f.test_name ?? '',
                citation: f.citation,
                confidence: f.extraction_confidence,
            });
            rows.push({ path: `fields.${i}.value`, label: 'value', value: String(f.value ?? '') });
            rows.push({ path: `fields.${i}.unit`, label: 'unit', value: f.unit ?? '' });
            rows.push({
                path: `fields.${i}.abnormal_flag`,
                label: 'abnormal_flag',
                value: f.abnormal_flag ?? '',
            });
            rows.push({
                path: `fields.${i}.collection_date`,
                label: 'collection_date',
                value: f.collection_date ?? '',
            });
        });
    } else if (docType === 'intake_form') {
        rows.push({ path: 'demographics.name', label: 'name', value: data.demographics?.name ?? '', citation: data.citation, confidence: data.extraction_confidence });
        rows.push({ path: 'demographics.dob', label: 'dob', value: data.demographics?.dob ?? '' });
        rows.push({ path: 'demographics.sex', label: 'sex', value: data.demographics?.sex ?? '' });
        rows.push({ path: 'chief_concern', label: 'chief_concern', value: data.chief_concern ?? '' });
        (data.current_medications || []).forEach((m, i) => {
            rows.push({ path: `current_medications.${i}.name`, label: `med[${i + 1}] name`, value: m.name ?? '' });
        });
        (data.allergies || []).forEach((a, i) => {
            rows.push({ path: `allergies.${i}.substance`, label: `allergy[${i + 1}] substance`, value: a.substance ?? '' });
        });
        rows.push({ path: 'family_history', label: 'family_history', value: data.family_history ?? '' });
    } else if (docType === 'medication_list' && Array.isArray(data.medications)) {
        data.medications.forEach((m, i) => {
            rows.push({
                path: `medications.${i}.name`,
                label: `[${i + 1}] name`,
                value: m.name ?? '',
                citation: m.citation,
                confidence: m.extraction_confidence,
            });
            rows.push({ path: `medications.${i}.dose`, label: 'dose', value: m.dose ?? '' });
            rows.push({ path: `medications.${i}.frequency`, label: 'frequency', value: m.frequency ?? '' });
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

function render() {
    const left = document.createElement('section');
    left.className = 'pane left';
    if (boot.document_url) {
        const frame = document.createElement('iframe');
        frame.id = 'w2-pdf-frame';
        frame.className = 'pdf-frame';
        frame.src = boot.document_url;
        left.appendChild(frame);
    } else {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No document URL — preview unavailable.';
        left.appendChild(empty);
    }

    const right = document.createElement('section');
    right.className = 'pane right';
    const heading = document.createElement('h2');
    heading.textContent = `Review: ${boot.doc_type || 'document'}`;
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
            const detail = { action, status, body };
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

    root.replaceChildren(left, right);
}

render();
