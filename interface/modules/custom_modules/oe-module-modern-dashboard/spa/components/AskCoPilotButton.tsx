/**
 * AskCoPilotButton — Slice 8.
 *
 * Pin the active OpenEMR session to the dashboard's patient and open
 * the existing Clinical Co-Pilot tab on the same patient. Two steps:
 *
 *   1. Render a hidden iframe at
 *      `/interface/patient_file/summary/demographics.php?set_pid=<pid>`.
 *      That URL lives at OpenEMR's `setpid()` site-effect entry point,
 *      so loading it changes `$_SESSION['pid']` for every other frame
 *      sharing the same Apache session.
 *   2. After the iframe fires `load`, call
 *      `window.top.navigateTab('<copilot-tab-path>', 'ccp')`. The
 *      Co-Pilot tab name (`ccp`) is fixed in the co-pilot bootstrap
 *      so we hard-code it here rather than introducing a new env var.
 *
 * The SPA reads OpenEMR's `pid` (numeric) from the picker handoff —
 * not the FHIR uuid — because the co-pilot's panel.js polls
 * `tab.php?action=current-patient` and gets back `{ pid }`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useRef, useState } from 'react';

const COPILOT_TAB_PATH =
    '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default';
const COPILOT_TAB_NAME = 'ccp';
const SETPID_PATH = '/interface/patient_file/summary/demographics.php';

interface AskCoPilotButtonProps {
    readonly openemrPid: string;
}

interface OpenEmrTopWindow extends Window {
    navigateTab?: (url: string, target: string) => void;
}

export function AskCoPilotButton({ openemrPid }: AskCoPilotButtonProps) {
    const [pinning, setPinning] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);

    function open() {
        if (typeof window === 'undefined') return;
        setError(null);
        setPinning(true);
        const top = window.top as OpenEmrTopWindow | null;
        if (!top || typeof top.navigateTab !== 'function') {
            setError('OpenEMR frame APIs unavailable — open this dashboard from the OpenEMR top menu, not directly.');
            setPinning(false);
            return;
        }
        // The hidden iframe + onload handler is mounted in JSX below;
        // setting the src triggers the load.
        const iframe = iframeRef.current;
        if (!iframe) {
            setError('Internal error: hidden iframe not mounted.');
            setPinning(false);
            return;
        }
        iframe.onload = () => {
            try {
                top.navigateTab!(COPILOT_TAB_PATH, COPILOT_TAB_NAME);
            } catch (err) {
                setError(err instanceof Error ? err.message : 'navigateTab failed');
            } finally {
                setPinning(false);
            }
        };
        iframe.src = `${SETPID_PATH}?set_pid=${encodeURIComponent(openemrPid)}`;
    }

    return (
        <>
            <button
                type="button"
                data-testid="ask-copilot-button"
                onClick={open}
                disabled={pinning}
                style={{
                    padding: '8px 14px',
                    borderRadius: 8,
                    border: '1px solid #1a6dbf',
                    background: pinning ? '#cce0f4' : '#1a6dbf',
                    color: '#ffffff',
                    fontWeight: 600,
                    fontSize: 13,
                    cursor: pinning ? 'wait' : 'pointer',
                    whiteSpace: 'nowrap',
                }}
            >
                {pinning ? 'Switching…' : 'Ask Co-Pilot'}
            </button>
            {error !== null && (
                <p role="alert" data-testid="ask-copilot-error" style={{ color: '#842029', fontSize: 12, margin: '4px 0 0' }}>
                    {error}
                </p>
            )}
            <iframe
                ref={iframeRef}
                title="OpenEMR pid switch"
                aria-hidden="true"
                data-testid="ask-copilot-iframe"
                style={{ position: 'absolute', width: 0, height: 0, border: 0, overflow: 'hidden' }}
            />
        </>
    );
}
