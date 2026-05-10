/**
 * MedsCard — covers data, empty, and error states.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { MedsCard } from '../../components/cards/MedsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { medsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('MedsCard', () => {
    test('renders medication rows from a populated Bundle', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationStatement', json: medsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Lisinopril 10mg')).toBeInTheDocument();
        });
        expect(screen.getByText(/active.*1 tablet daily/)).toBeInTheDocument();
    });

    test('renders the empty state', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationStatement', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('meds-empty')).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationStatement', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('meds-error')).toBeInTheDocument();
        });
    });
});
