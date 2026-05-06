// W2 upload bridge — shared module for "Review with AI" affordance on
// any OpenEMR document upload page that ISN'T the clinical-copilot
// chat panel.
//
// The chat panel itself owns the in-place review modal (panel.js +
// review.js). Other upload sites (general document upload, patient
// portal, fax/sms attachments — see UPLOAD_COVERAGE.md) don't have
// panel.js loaded and don't have a chat conversation context. For
// those, this bridge:
//
//   1. Exposes window.W2UploadBridge.promoteExistingDocument(args)
//      which POSTs to upload-existing.php to create the
//      pending_extraction row + run /extract on a doc already in the
//      OpenEMR documents tree.
//
//   2. Exposes window.W2UploadBridge.openReviewWindow(reviewUrl)
//      which navigates to the standalone review.php in a new window
//      (or a same-window fallback if popups are blocked) so the user
//      can drive the same accept/deny outcome surface they get from
//      the chat panel.
//
// Pages that include this bridge can wire it into their existing UI:
//   <script src="${WEBROOT}/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-upload-bridge.js"></script>
//   <button onclick="W2UploadBridge.review(123, 1, 'lab_pdf', csrf)">Review with AI</button>
//
// The bridge does NOT depend on panel.js. It's safe to drop into any
// page that has access to the user's CSRF token. CSRF is required —
// upload-existing.php verifies it the same way upload.php does.

(function (root) {
    'use strict';

    /**
     * @typedef {Object} PromoteArgs
     * @property {number|string} documentId   OpenEMR documents.id
     * @property {number|string} patientId    OpenEMR pid (integer)
     * @property {'lab_pdf'|'intake_form'|'medication_list'} docType
     * @property {string}        csrfToken    CSRF token from the host page
     * @property {string=}       conversationId optional, only relevant for accept_session
     * @property {string=}       extractMode  'stub' for smoke tests; ignored otherwise
     * @property {string=}       extractTestToken  paired with extractMode='stub'
     */

    /**
     * Promote an existing OpenEMR document into a W2 pending_extraction
     * row + run /extract on it. Resolves with { pending_id, review_url }
     * on success. Rejects with an Error containing the JSON detail on
     * failure.
     *
     * @param {PromoteArgs} args
     * @returns {Promise<{pending_id:number, document_id:string, doc_type:string, review_url:string, extract:object}>}
     */
    async function promoteExistingDocument(args) {
        if (!args || !args.documentId || !args.patientId || !args.docType) {
            throw new Error('W2UploadBridge.promoteExistingDocument: documentId, patientId, docType required');
        }
        if (!args.csrfToken) {
            throw new Error('W2UploadBridge.promoteExistingDocument: csrfToken required');
        }

        const url = computeWebroot()
            + '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload-existing.php';

        const fd = new FormData();
        fd.append('document_id', String(args.documentId));
        fd.append('patient_id', String(args.patientId));
        fd.append('doc_type', String(args.docType));
        fd.append('csrf_token_form', String(args.csrfToken));
        if (args.conversationId) fd.append('conversation_id', String(args.conversationId));

        const headers = {};
        if (args.extractMode === 'stub' && args.extractTestToken) {
            headers['X-W2-Extract-Mode'] = 'stub';
            headers['X-W2-Test-Cleanup-Token'] = args.extractTestToken;
        }
        // Mirror the X-CSRF-Token header so upload-existing.php's fallback
        // accept-either-form CSRF check works in browsers that drop the
        // form field on certain dev proxies.
        headers['X-CSRF-Token'] = String(args.csrfToken);

        const res = await fetch(url, {
            method: 'POST',
            body: fd,
            credentials: 'same-origin',
            headers,
        });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
        if (!json || json.status !== 'ok' || !json.data || !json.data.pending_id) {
            const detail = json && json.detail ? json.detail : (json && json.error) ? json.error : `HTTP ${res.status}`;
            throw new Error(`W2UploadBridge: promote failed — ${detail}`);
        }
        return json.data;
    }

    /**
     * Open the standalone review.php in a new window for the given
     * pending_extraction id. Falls back to same-window navigation when
     * popups are blocked so the user always reaches the review surface.
     *
     * @param {string} reviewUrl — fully-qualified review.php?id=N URL
     */
    function openReviewWindow(reviewUrl) {
        if (!reviewUrl) return;
        const win = window.open(reviewUrl, 'w2-review', 'noopener=yes,width=1200,height=900');
        if (!win) {
            // Pop-ups blocked — fall back to same-window navigation.
            window.location.href = reviewUrl;
        }
    }

    /**
     * Convenience: promote-then-open. The most common caller pattern.
     * Returns the promoteResponse on success; rejects on failure.
     *
     * @param {PromoteArgs} args
     */
    async function review(args) {
        const data = await promoteExistingDocument(args);
        openReviewWindow(data.review_url);
        return data;
    }

    /**
     * Best-effort webroot detection. OpenEMR exposes the webroot via
     * a global on most rendered pages (`webroot_url` or `webroot`).
     * Fall back to the script's own pathname if neither is set.
     */
    function computeWebroot() {
        if (typeof root.webroot_url === 'string' && root.webroot_url) return root.webroot_url;
        if (typeof root.webroot === 'string' && root.webroot) return root.webroot;
        // Last resort: peel back from this script's URL.
        const scripts = document.getElementsByTagName('script');
        for (const s of scripts) {
            if (s.src && s.src.includes('/oe-module-clinical-copilot/public/w2-upload-bridge.js')) {
                return s.src.split('/interface/')[0];
            }
        }
        return '';
    }

    // Public surface.
    root.W2UploadBridge = {
        promoteExistingDocument,
        openReviewWindow,
        review,
    };

    // Custom-event API for pages that want a no-JS-coupling integration:
    // dispatch a `w2:review-existing-document` CustomEvent on `document`
    // with detail = PromoteArgs and the bridge will fire the flow.
    document.addEventListener('w2:review-existing-document', async (ev) => {
        try {
            const args = (ev && ev.detail) ? ev.detail : null;
            if (!args) return;
            await review(args);
        } catch (err) {
            // Surface the error on a sibling event so listeners can react
            // without subclassing the bridge.
            document.dispatchEvent(new CustomEvent('w2:review-error', {
                detail: { message: err && err.message ? err.message : String(err) },
            }));
        }
    });
}(typeof window !== 'undefined' ? window : globalThis));
