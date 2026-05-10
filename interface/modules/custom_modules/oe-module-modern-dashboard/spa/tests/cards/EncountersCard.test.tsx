/**
 * EncountersCard — covers data, empty, error.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EncountersCard } from '../../components/cards/EncountersCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { encountersBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('EncountersCard', () => {
    test('collapsed by default; expand reveals encounter rows', async () => {
        renderWithQuery(<EncountersCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Encounter', json: encountersBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('encounters-count')).toHaveTextContent('1');
        });
        expect(screen.getByTestId('encounters-preview')).toHaveTextContent('Most recent: 2026-04-22');
        await userEvent.click(screen.getByTestId('encounters-toggle'));
        await waitFor(() => {
            expect(screen.getByText('2026-04-22')).toBeInTheDocument();
        });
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
});
