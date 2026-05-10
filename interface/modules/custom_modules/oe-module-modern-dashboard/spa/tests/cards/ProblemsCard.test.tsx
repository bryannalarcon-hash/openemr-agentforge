/**
 * ProblemsCard — data, empty, error.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { ProblemsCard } from '../../components/cards/ProblemsCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { problemsBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('ProblemsCard', () => {
    test('renders condition rows immediately (≤5 entries → no toggle)', async () => {
        renderWithQuery(<ProblemsCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/Condition', json: problemsBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Hypertension')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('problems-toggle')).not.toBeInTheDocument();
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

    test('Edit anchor uses the medical_problem category', async () => {
        renderWithQuery(<ProblemsCard patientId={PATIENT_ID} openemrPid="9" />, {
            fixtures: [{ contains: '/Condition', json: problemsBundle }],
        });
        await waitFor(() => expect(screen.getByTestId('problems-edit')).toBeInTheDocument());
        const href = screen.getByTestId('problems-edit').getAttribute('href');
        expect(href).toContain('category=medical_problem');
        expect(href).toContain('set_pid=9');
    });
});
