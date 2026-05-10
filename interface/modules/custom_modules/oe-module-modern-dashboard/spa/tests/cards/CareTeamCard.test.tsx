/**
 * CareTeamCard — data, empty, error, edit link.
 *
 * @package   ModernDashboard
 */
import { describe, expect, test } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { CareTeamCard } from '../../components/cards/CareTeamCard';
import { renderWithQuery } from '../helpers/render-with-query';
import { careTeamBundle, emptyBundle, PATIENT_ID } from '../fixtures/bundles';

describe('CareTeamCard', () => {
    test('renders care-team rows + participants immediately', async () => {
        renderWithQuery(<CareTeamCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/CareTeam', json: careTeamBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText('Primary Care Team')).toBeInTheDocument();
        });
        expect(screen.getByText(/Dr. Jane Smith.*Primary care provider/)).toBeInTheDocument();
    });

    test('renders the empty state with the custom message', async () => {
        renderWithQuery(<CareTeamCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/CareTeam', json: emptyBundle }],
        });
        await waitFor(() => {
            expect(screen.getByText(/No care-team members on record/)).toBeInTheDocument();
        });
    });

    test('renders the error state on 500', async () => {
        renderWithQuery(<CareTeamCard patientId={PATIENT_ID} />, {
            fixtures: [{ contains: '/CareTeam', json: { error: 'x' }, status: 500 }],
        });
        await waitFor(() => {
            expect(screen.getByTestId('careteam-error')).toBeInTheDocument();
        });
    });

    test('Edit anchor points at demographics (CareTeam = primary provider)', async () => {
        renderWithQuery(<CareTeamCard patientId={PATIENT_ID} openemrPid="11" />, {
            fixtures: [{ contains: '/CareTeam', json: careTeamBundle }],
        });
        await waitFor(() => expect(screen.getByTestId('careteam-edit')).toBeInTheDocument());
        const href = screen.getByTestId('careteam-edit').getAttribute('href');
        expect(href).toContain('/interface/patient_file/summary/demographics.php');
        expect(href).toContain('set_pid=11');
    });
});
