/**
 * AllergiesCard — covers data (collapsed + expand), empty, error.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AllergiesCard } from '../../components/cards/AllergiesCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { allergiesBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('AllergiesCard', () => {
    test('collapsed by default; expand reveals row list', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: allergiesBundle }],
        });
        // Collapsed view: count badge + preview only; no list.
        await waitFor(() => {
            expect(screen.getByTestId('allergies-count')).toHaveTextContent('2');
        });
        expect(screen.getByTestId('allergies-preview')).toHaveTextContent(/Penicillin.*Latex/);
        expect(screen.queryByTestId('allergies-list')).not.toBeInTheDocument();
        // Click expand → full list materializes with severity metadata.
        await userEvent.click(screen.getByTestId('allergies-toggle'));
        await waitFor(() => {
            expect(screen.getByTestId('allergies-list')).toBeInTheDocument();
        });
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(2);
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
        expect(screen.queryByTestId('allergies-toggle')).not.toBeInTheDocument();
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
