/**
 * AllergiesCard — covers data, empty, and error states.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { AllergiesCard } from '../../components/cards/AllergiesCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { allergiesBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('AllergiesCard', () => {
    test('renders allergy rows from a populated Bundle', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: allergiesBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Penicillin')).toBeInTheDocument();
        });
        expect(screen.getByText('Latex')).toBeInTheDocument();
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(2);
        // Severity / criticality annotations land in the metadata tail.
        expect(screen.getByText(/criticality: high · severity: severe/)).toBeInTheDocument();
    });

    test('renders the empty state when the Bundle has no entries', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-empty')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('allergies-list')).not.toBeInTheDocument();
    });

    test('renders the error state on a 500 response', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: { error: 'oops' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-error')).toBeInTheDocument();
        });
        expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    });
});
