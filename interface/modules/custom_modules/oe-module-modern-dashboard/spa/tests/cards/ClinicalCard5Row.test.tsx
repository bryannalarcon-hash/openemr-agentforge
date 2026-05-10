/**
 * ClinicalCard 5-row preview behavior — pinned at the shell level
 * via a card with > 5 fixture rows so we exercise the toggle code
 * path that the per-card tests can't (their fixtures are small).
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AllergiesCard } from '../../components/cards/AllergiesCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { PATIENT_ID } from '../fixtures/bundles';

function makeAllergyBundle(count: number) {
    return {
        resourceType: 'Bundle',
        type: 'searchset',
        entry: Array.from({ length: count }, (_, i) => ({
            resource: {
                resourceType: 'AllergyIntolerance',
                id: `a${i + 1}`,
                code: { text: `Allergen-${i + 1}` },
            },
        })),
    };
}

describe('ClinicalCard 5-row preview', () => {
    test('shows first 5 of 8 rows by default; toggle expands to all 8', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: makeAllergyBundle(8) }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-count')).toHaveTextContent('8');
        });
        // Default: 5 rows visible.
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(5);
        // Toggle reads "Show all (8)".
        const toggle = screen.getByTestId('allergies-toggle');
        expect(toggle).toHaveTextContent('Show all (8)');
        // Expand → 8 rows.
        await userEvent.click(toggle);
        await waitFor(() => {
            expect(screen.getAllByTestId('allergies-item')).toHaveLength(8);
        });
        expect(toggle).toHaveTextContent('Show less');
        // Collapse → back to 5.
        await userEvent.click(toggle);
        await waitFor(() => {
            expect(screen.getAllByTestId('allergies-item')).toHaveLength(5);
        });
    });

    test('exactly 5 rows: no toggle (boundary case)', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: makeAllergyBundle(5) }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-count')).toHaveTextContent('5');
        });
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(5);
        expect(screen.queryByTestId('allergies-toggle')).not.toBeInTheDocument();
    });

    test('1 row: shows it, no toggle', async () => {
        renderWithQuery(<AllergiesCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/AllergyIntolerance', json: makeAllergyBundle(1) }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('allergies-count')).toHaveTextContent('1');
        });
        expect(screen.getAllByTestId('allergies-item')).toHaveLength(1);
        expect(screen.queryByTestId('allergies-toggle')).not.toBeInTheDocument();
    });
});
