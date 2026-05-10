/**
 * ProblemsCard — covers data, empty, error.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ProblemsCard } from '../../components/cards/ProblemsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { problemsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('ProblemsCard', () => {
    test('collapsed by default; expand reveals row list', async () => {
        renderWithQuery(<ProblemsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Condition', json: problemsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('problems-count')).toHaveTextContent('1');
        });
        expect(screen.getByTestId('problems-preview')).toHaveTextContent('Hypertension');
        expect(screen.queryByTestId('problems-list')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('problems-toggle'));
        await waitFor(() => {
            expect(screen.getByText('Hypertension')).toBeInTheDocument();
        });
        expect(screen.getByText(/Active.*2024-03-15/)).toBeInTheDocument();
    });

    test('renders the empty state', async () => {
        renderWithQuery(<ProblemsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Condition', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('problems-empty')).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<ProblemsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Condition', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('problems-error')).toBeInTheDocument();
        });
    });
});
