-- W2 pending_extraction table — tracks the lifecycle of every uploaded
-- document from VLM extraction through the human review outcome.
--
-- Schema lives in the OpenEMR MariaDB (not the rag Postgres). Created
-- via a Doctrine migration in production; this file documents the same
-- DDL and is runnable directly against MariaDB for local dev.
--
-- States:
--   pending           -- file persisted, extraction in flight or just returned
--   accepted_db       -- structured rows written to procedure_result/lists/etc.
--   accepted_session  -- extraction handed off to agent /extraction/session
--   denied            -- file kept as DocumentReference; no structured data

CREATE TABLE IF NOT EXISTS pending_extraction (
    id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    document_id     VARCHAR(64) NOT NULL,
    patient_id      INT UNSIGNED NOT NULL,
    doc_type        ENUM('lab_pdf', 'intake_form', 'medication_list') NOT NULL,
    status          ENUM('pending', 'accepted_db', 'accepted_session', 'denied') NOT NULL DEFAULT 'pending',
    extraction_json LONGTEXT NULL,
    edited_json     LONGTEXT NULL,        -- the version the user submitted from review screen
    conversation_id VARCHAR(64) NULL,     -- populated when status = accepted_session
    reviewer_id     INT UNSIGNED NULL,    -- user who clicked the outcome button
    reviewed_at     DATETIME NULL,
    created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_pending_document (document_id),
    KEY idx_pending_patient (patient_id),
    KEY idx_pending_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
