/**
 * MedsCard — covers data, empty, and error states.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { MedsCard } from '../../components/cards/MedsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { activeMedsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('MedsCard', () => {
    test('renders active MedicationRequest rows from a populated Bundle', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            // MedsCard projects MedicationRequest filtered to status=active
            // (OpenEMR FHIR R4 doesn't expose MedicationStatement).
            fixtures: [{ contains: '/MedicationRequest', json: activeMedsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Lisinopril 10mg')).toBeInTheDocument();
        });
        expect(screen.getByText(/1 tablet daily/)).toBeInTheDocument();
    });

    test('renders the empty state', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('meds-empty')).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('meds-error')).toBeInTheDocument();
        });
    });
});
