/**
 * MedsCard — data, empty, error, edit link.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { MedsCard } from '../../components/cards/MedsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { activeMedsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('MedsCard', () => {
    test('renders active MedicationRequest rows immediately', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/MedicationRequest', json: activeMedsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Lisinopril 10mg')).toBeInTheDocument();
        });
        expect(screen.getByText(/1 tablet daily/)).toBeInTheDocument();
        expect(screen.queryByTestId('meds-toggle')).not.toBeInTheDocument();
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

    test('Edit anchor points at the medication category', async () => {
        renderWithQuery(<MedsCard patientId={PATIENT_ID} openemrPid="3" />, {
            fixtures: [{ contains: '/MedicationRequest', json: activeMedsBundle }],
        });
        await waitFor(() => expect(screen.getByTestId('meds-edit')).toBeInTheDocument());
        expect(screen.getByTestId('meds-edit').getAttribute('href')).toContain('category=medication');
    });
});
