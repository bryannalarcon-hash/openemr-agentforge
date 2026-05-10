/**
 * EncountersCard — data, empty, error, edit link.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { EncountersCard } from '../../components/cards/EncountersCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { encountersBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('EncountersCard', () => {
    test('renders encounter rows immediately (≤5)', async () => {
        renderWithQuery(<EncountersCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Encounter', json: encountersBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('2026-04-22')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('encounters-toggle')).not.toBeInTheDocument();
        expect(screen.getByText(/ambulatory.*finished.*Annual physical/)).toBeInTheDocument();
    });

    test('renders the empty state', async () => {
        renderWithQuery(<EncountersCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Encounter', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('encounters-empty')).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<EncountersCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Encounter', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('encounters-error')).toBeInTheDocument();
        });
    });

    test('Edit anchor points at the encounter history page with enc tab target', async () => {
        renderWithQuery(<EncountersCard patientId={PATIENT_ID} openemrPid="7" />, {
            fixtures: [{ contains: '/Encounter', json: encountersBundle }],
        });
        await waitFor(() => expect(screen.getByTestId('encounters-edit')).toBeInTheDocument());
        const editEl = screen.getByTestId('encounters-edit');
        expect(editEl.getAttribute('href')).toContain('/interface/patient_file/history/encounters.php');
        expect(editEl.getAttribute('href')).toContain('set_pid=7');
        expect(editEl.getAttribute('target')).toBe('enc');
    });
});
