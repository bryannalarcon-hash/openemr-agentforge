/**
 * MedsCard — covers data, empty, error.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { MedsCard } from '../../components/cards/MedsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { activeMedsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('MedsCard', () => {
    test('collapsed by default; expand reveals active MedicationRequest rows', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            // MedsCard projects MedicationRequest filtered to status=active
            // (OpenEMR FHIR R4 doesn't expose MedicationStatement).
            fixtures: [{ contains: '/MedicationRequest', json: activeMedsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('meds-count')).toHaveTextContent('1');
        });
        expect(screen.getByTestId('meds-preview')).toHaveTextContent('Lisinopril 10mg');
        await userEvent.click(screen.getByTestId('meds-toggle'));
        await waitFor(() => {
            expect(screen.getByTestId('meds-list')).toBeInTheDocument();
        });
        expect(screen.getByText('Lisinopril 10mg')).toBeInTheDocument();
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
