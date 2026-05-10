/**
 * PrescriptionsCard — data, empty, error, edit link.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { PrescriptionsCard } from '../../components/cards/PrescriptionsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { prescriptionsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('PrescriptionsCard', () => {
    test('renders MedicationRequest rows immediately (≤5)', async () => {
        renderWithQuery(<PrescriptionsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: prescriptionsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Atorvastatin 20mg')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('prescriptions-toggle')).not.toBeInTheDocument();
        expect(screen.getByText(/active.*at bedtime.*2026-01-12/)).toBeInTheDocument();
    });

    test('renders the empty state', async () => {
        renderWithQuery(<PrescriptionsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('prescriptions-empty')).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<PrescriptionsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('prescriptions-error')).toBeInTheDocument();
        });
    });

    test('Edit anchor uses /controller.php?prescription&list&id=<pid> shape', async () => {
        renderWithQuery(<PrescriptionsCard patientId={PATIENT_ID} openemrPid="42" />, {
            fixtures: [{ contains: '/MedicationRequest', json: prescriptionsBundle }],
        });
        await waitFor(() => expect(screen.getByTestId('prescriptions-edit')).toBeInTheDocument());
        const href = screen.getByTestId('prescriptions-edit').getAttribute('href');
        expect(href).toContain('/controller.php?prescription&list&id=42');
    });
});
