/**
 * AllergiesCard — covers data, empty, error states, plus the edit
 * link surfacing when openemrPid is supplied.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { AllergiesCard } from '../../components/cards/AllergiesCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { allergiesBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('AllergiesCard', () => {
    test('renders all rows immediately when count ≤ 5; no Show-all toggle', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: allergiesBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-count')).toHaveTextContent('2');
        });
        // 2 entries (< 5) means everything visible by default and no toggle.
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(2);
        expect(screen.queryByTestId('allergies-toggle')).not.toBeInTheDocument();
        expect(screen.getByText('Penicillin')).toBeInTheDocument();
        expect(screen.getByText('Latex')).toBeInTheDocument();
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

    test('Edit anchor renders when openemrPid is supplied; href has set_pid + classic URL', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} openemrPid="42" />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: allergiesBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-edit')).toBeInTheDocument();
        });
        const href = screen.getByTestId('allergies-edit').getAttribute('href');
        expect(href).toContain('/interface/patient_file/summary/stats_full.php');
        expect(href).toContain('category=allergy');
        expect(href).toContain('set_pid=42');
    });

    test('Edit anchor hidden when no openemrPid', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: allergiesBundle }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-card')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('allergies-edit')).not.toBeInTheDocument();
    });
});
