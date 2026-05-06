# W2 Upload-popup coverage

_Last refreshed: 2026-05-05._

The W2 review-popup flow (extract → review modal → accept-to-chart /
accept-for-conversation / deny) is the load-bearing UX for the
clinical-copilot module. The user asked: "the upload page popup
should happen everywhere these documents are uploaded."

This file enumerates every file-upload entry point in the OpenEMR
fork and records whether the W2 popup is wired, scheduled, or
deliberately out-of-scope. The two source-of-truth columns are
`Currently wired?` (factual — what the code does today) and `Should
be wired?` (judgement call — does the user role + doc type make
sense for the W2 flow). Update this file as wiring lands.

A site is **in-scope** for the W2 popup when:

* the uploader is a clinician, front-desk, or portal patient, AND
* the file is plausibly a lab report, intake form, or medication list
  (or could carry one — e.g., fax attachments).

A site is **out-of-scope** when the file type is administrative
(billing files, EDI, configuration imports, language packs) or the
flow is structurally incompatible (DICOM uploads, CCDA imports
already routed through care-coordination).

---

## Wired today

| Site | File:line | How |
|---|---|---|
| **Chat panel paperclip (in-conversation upload)** | `interface/modules/custom_modules/oe-module-clinical-copilot/public/panel.js:1665+` (`#w2-upload-button` listener) | `panel.js` calls `upload.php` → opens review modal in same window. Conversation-id threaded so accept_session is enabled. |
| **Standalone W2 upload page** | `interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php` | Direct multipart endpoint. Public — any caller with the user's CSRF token can drive it. README-week2.md "Path A". |
| **OpenEMR general document upload (post-upload affordance)** | `templates/documents/general_upload.html` (Smarty) → `w2-upload-bridge.js` → `upload-existing.php` | After C_Document persists the file, the upload form re-renders with a "Review with AI (extract + accept)" button per file. Click → bridge calls `upload-existing.php` to create a `pending_extraction` row, runs `/extract`, then opens `review.php` in a new window. |

## Scheduled (in-scope follow-ups)

These are clinical-document upload sites that should plausibly route
through the W2 popup but require additional per-page wiring. Each
follow-up is a small, mostly-mechanical patch (add a similar `<script
src="w2-upload-bridge.js">` + dispatch a `w2:review-existing-document`
CustomEvent) once the upload completes.

| Site | File:line | Why scheduled |
|---|---|---|
| **Patient portal documents** | `portal/patient/templates/OnsiteDocumentListView.tpl.php:600+` posts to `library/ajax/upload.php?parent_id=Patient&patient_id=...` | Portal upload flow runs as the patient identity. Wiring the popup there means a patient could trigger /extract — fine for portal-side intake forms but needs a different role-gate on the agent side. Defer until the agent's auth gate gets a `principal-is-patient` carveout. |
| **OpenEMR documents drag-drop dropzone** | `templates/documents/general_upload.html:74` posts to `library/ajax/upload.php` | Different code path from the form-submit branch. The current MR wires the form-submit affordance (which is what the user sees on the same page); the dropzone fires a separate JS pipeline that doesn't re-render the form, so the same template-based hook doesn't catch it. Follow-up: add a Dropzone `success` handler that dispatches `w2:review-existing-document`. |
| **Fax/SMS message attachments** | `interface/modules/custom_modules/oe-module-faxsms/messageUI.php:1083, 1252` (Dropzone for inbound fax handling) | Some inbound faxes are clinical (lab reports faxed from outside lab). The current Dropzone posts to a custom handler with no clear `document_id` return path. Defer until that pipeline returns the OpenEMR documents.id so the bridge can promote it. |
| **Patient demographics intake-form upload** | `interface/patient_file/summary/demographics.php` (file inputs scattered across the form) | Demographics page has narrow per-field uploads (insurance card, ID photo) that don't carry the lab/intake/medication doc shapes the W2 schemas require. Out of immediate scope for the W2 schema set; reconsider when an `id_document` schema is added. |

## Out of scope (with rationale)

These are upload sites the W2 popup would NOT improve. Most are
non-clinical (billing, configuration, language packs) or already have
a dedicated review surface that overlaps with W2.

| Site | File | Rationale |
|---|---|---|
| **ERA payment file** | `interface/billing/era_payments.php` | Financial/EDI; not a clinical document. Posts to billing pipeline. |
| **EDI 835 / 271 / X12 uploads** | `interface/billing/edih_view.php`, `interface/billing/edi_271.php`, `interface/billing/sl_eob_search.php` | Financial / claims / eligibility EDI. Out of clinical-copilot scope. |
| **CCDA / CCR import** | `interface/modules/zend_modules/module/Carecoordination/view/carecoordination/ccd/upload.phtml` and `module/Ccr/view/ccr/ccr/index.phtml` | Already has a structured-import pipeline (Care Coordination module). W2's free-form VLM extraction would conflict with the CCDA-specific schema work. |
| **CAMOS form admin** | `interface/forms/CAMOS/admin.php` | Configuration import for a specialty form. Not clinical content. |
| **Holiday calendar import** | `interface/main/holidays/import_holidays.php` | Calendar configuration; admin tool. |
| **Layout / service-codes CSV** | `interface/super/layout_service_codes.php` | Schema configuration; admin tool. |
| **Document templates upload** | `interface/super/manage_document_templates.php` | Site-wide document templates (downloadable patient forms). The templates themselves are configuration; patient-completed copies WOULD be in scope but those route through the portal/OnsiteDocumentListView path above. |
| **Site files management** | `interface/super/manage_site_files.php` | Site asset management; admin tool. |
| **Language CSV load** | `interface/language/csv/load_csv_file.php` | i18n configuration; admin tool. |
| **Eye Mag specialty form** | `interface/forms/eye_mag/save.php` | Auto-persists imaging during the eye encounter via `addNewDocument()` directly. The flow is already inline with the encounter form; popping a separate W2 review modal would interrupt the specialty-form workflow. |
| **DICOM zip uploads** | `interface/modules/zend_modules/module/Documents/view/...` (DICOM branch in C_Document::upload_action_process) | DICOM has its own viewer + extraction pipeline. W2's PDF/image extractor would not understand DICOM tags. |

---

## How to wire a new site

1. Include the bridge script:
   ```html
   <script src="${WEBROOT}/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-upload-bridge.js"></script>
   ```
2. Either call directly:
   ```js
   await W2UploadBridge.review({
       documentId: theNewDocId,
       patientId: thePatientPid,
       docType: 'lab_pdf', // or 'intake_form' / 'medication_list'
       csrfToken: theCsrfToken,
   });
   ```
   Or dispatch a custom event so the bridge fires asynchronously:
   ```js
   document.dispatchEvent(new CustomEvent('w2:review-existing-document', { detail: { ... } }));
   ```
3. The bridge POSTs to `upload-existing.php` to promote the existing
   document into a `pending_extraction` row, runs `/extract`, and
   opens `review.php?id=N` in a new window. The user gets the
   accept-to-chart / accept-for-conversation / deny outcome surface
   without leaving the page they uploaded from.

## Smoke test

`agent/tests/smoke/w2-upload-coverage.smoke.ts` exercises the
General-Document-Upload path: it uploads a PDF via the OpenEMR
upload form, clicks "Review with AI", and asserts the W2 review
modal opens with extraction populated.
