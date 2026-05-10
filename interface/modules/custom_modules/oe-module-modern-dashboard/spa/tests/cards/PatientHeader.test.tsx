/**
 * PatientHeader — covers data + error states + Ask-Co-Pilot mount gate.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { PatientHeader } from '../../components/PatientHeader';
import { renderWithQuery } from '../helpers/render-with-query';
import { patientResource, PATIENT_ID } from '../fixtures/bundles';

describe('PatientHeader', () => {
    test('renders Patient name, DOB, sex, MRN, status from FHIR data', async () => {
        renderWithQuery(<PatientHeader patientId={PATIENT_ID} />, {
            fixtures: [{ contains: `/Patient/${PATIENT_ID}`, json: patientResource }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('patient-header')).toBeInTheDocument();
        });
        expect(screen.getByTestId('patient-name')).toHaveTextContent('Jane Doe');
        expect(screen.getByTestId('patient-dob')).toHaveTextContent('1985-06-12');
        expect(screen.getByTestId('patient-sex')).toHaveTextContent('Female');
        expect(screen.getByTestId('patient-mrn')).toHaveTextContent('MRN-9001');
        expect(screen.getByTestId('patient-active')).toHaveTextContent('Active');
    });

    test('renders the error state on 404', async () => {
        renderWithQuery(<PatientHeader patientId={PATIENT_ID} />, {
            fixtures: [{ contains: `/Patient/${PATIENT_ID}`, json: { error: 'not found' }, status: 404 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('patient-header-error')).toBeInTheDocument();
        });
        expect(screen.getByTestId('patient-header-error')).toHaveAttribute('data-error-kind', 'not_found');
    });

    test('hides the Ask-Co-Pilot button when openemrPid is null', async () => {
        renderWithQuery(<PatientHeader patientId={PATIENT_ID} />, {
            fixtures: [{ contains: `/Patient/${PATIENT_ID}`, json: patientResource }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('patient-header')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('ask-copilot-button')).not.toBeInTheDocument();
    });

    test('shows the Ask-Co-Pilot button when openemrPid is provided', async () => {
        renderWithQuery(<PatientHeader patientId={PATIENT_ID} openemrPid="42" />, {
            fixtures: [{ contains: `/Patient/${PATIENT_ID}`, json: patientResource }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('ask-copilot-button')).toBeInTheDocument();
        });
    });
});
