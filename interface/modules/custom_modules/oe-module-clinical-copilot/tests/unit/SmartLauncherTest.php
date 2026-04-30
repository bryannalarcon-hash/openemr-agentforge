<?php

/**
 * SmartLauncherTest — PHPUnit tests for SmartLauncher.
 *
 * These tests exercise the SmartLauncher in isolation using a test-double
 * subclass that stubs the httpGet/httpPost protected methods.  They do NOT
 * require a live OpenEMR database or a running OAuth server.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

namespace OpenEMR\Tests\Modules\ClinicalCopilot;

use OpenEMR\Modules\ClinicalCopilot\SmartLauncher;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\TestCase;
use Psr\Log\NullLogger;

#[CoversClass(SmartLauncher::class)]
#[Group('isolated')]
final class SmartLauncherTest extends TestCase
{
    // ─── Fixtures ─────────────────────────────────────────────────────────────

    private const ISS      = 'https://openemr.local/apis/default/fhir';
    private const LAUNCH   = 'test-launch-token';
    private const PID      = 42;
    private const CLIENT   = 'copilot-test';
    private const REDIRECT = 'https://openemr.local/copilot/callback';

    private const DISCOVERY = [
        'authorization_endpoint' => 'https://openemr.local/oauth2/default/authorize',
        'token_endpoint'         => 'https://openemr.local/oauth2/default/token',
    ];

    private const ACCESS_TOKEN  = 'access-tok-abc123';
    private const REFRESH_TOKEN = 'refresh-tok-xyz789';

    /** @var array<string, mixed> */
    private array $session = [];

    protected function setUp(): void
    {
        parent::setUp();
        // Reset the shared session array before each test.
        $this->session = [];
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Create a SmartLauncher with the PHP session replaced by $this->session
     * and HTTP stubbed by $getResponse / $postResponse.
     *
     * @param array<string, mixed>       $getResponse   JSON decoded response for httpGet
     * @param array<string, mixed>       $postResponse  JSON decoded response for httpPost
     */
    private function makeLauncher(
        array $getResponse  = [],
        array $postResponse = [],
    ): SmartLauncher {
        $session    = &$this->session;
        $getResp    = $getResponse;
        $postResp   = $postResponse;

        return new class (new NullLogger(), self::REDIRECT, self::CLIENT, $session, $getResp, $postResp)
            extends SmartLauncher
        {
            /**
             * @param array<string, mixed> $sessionRef
             * @param array<string, mixed> $getResp
             * @param array<string, mixed> $postResp
             */
            public function __construct(
                \Psr\Log\LoggerInterface $logger,
                string $redirectUri,
                string $clientId,
                private array &$sessionRef,
                private array $getResp,
                private array $postResp,
            ) {
                parent::__construct($logger, $redirectUri, $clientId);
            }

            /** @return array<string, mixed> */
            protected function &session(): array
            {
                $ns = 'clinical_copilot_smart';
                if (!isset($this->sessionRef[$ns])) {
                    $this->sessionRef[$ns] = [];
                }
                return $this->sessionRef[$ns];
            }

            /** @return array<string, mixed> */
            protected function httpGet(string $url): array
            {
                return $this->getResp;
            }

            /** @return array<string, mixed> */
            protected function httpPost(string $url, array $fields): array
            {
                return $this->postResp;
            }
        };
    }

    // ─── Tests — initiate() ───────────────────────────────────────────────────

    public function testInitiateReturnsAuthorizationUrl(): void
    {
        $launcher = $this->makeLauncher(getResponse: self::DISCOVERY);
        $url = $launcher->initiate(self::ISS, self::LAUNCH, self::PID);

        self::assertStringStartsWith(
            self::DISCOVERY['authorization_endpoint'],
            $url,
            'initiate() should return an authorization URL starting with the discovered endpoint.'
        );
    }

    public function testInitiateIncludesRequiredOAuthParams(): void
    {
        $launcher = $this->makeLauncher(getResponse: self::DISCOVERY);
        $url = $launcher->initiate(self::ISS, self::LAUNCH, self::PID);

        $parsed = parse_url($url);
        parse_str($parsed['query'] ?? '', $qs);

        self::assertSame('code',    $qs['response_type'] ?? null);
        self::assertSame(self::CLIENT,   $qs['client_id'] ?? null);
        self::assertSame(self::REDIRECT, $qs['redirect_uri'] ?? null);
        self::assertSame('S256',    $qs['code_challenge_method'] ?? null);
        self::assertSame(self::LAUNCH,   $qs['launch'] ?? null);
        self::assertNotEmpty($qs['code_challenge'] ?? '', 'code_challenge should be present');
        self::assertNotEmpty($qs['state'] ?? '', 'state should be present');
    }

    public function testInitiatePersistsPendingInSession(): void
    {
        $launcher = $this->makeLauncher(getResponse: self::DISCOVERY);
        $launcher->initiate(self::ISS, self::LAUNCH, self::PID);

        self::assertArrayHasKey(
            'pending',
            $this->session['clinical_copilot_smart'] ?? [],
            'Pending PKCE data should be stored in the session.'
        );
    }

    public function testInitiateThrowsOnDiscoveryFailure(): void
    {
        $launcher = $this->makeLauncher(getResponse: []); // missing endpoints
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches('/discovery failed/i');
        $launcher->initiate(self::ISS, self::LAUNCH, self::PID);
    }

    // ─── Tests — exchangeCode() ───────────────────────────────────────────────

    public function testExchangeCodeReturnsAccessToken(): void
    {
        $launcher = $this->makeLauncher(
            getResponse:  self::DISCOVERY,
            postResponse: [
                'access_token'  => self::ACCESS_TOKEN,
                'refresh_token' => self::REFRESH_TOKEN,
                'expires_in'    => 3600,
            ]
        );

        // Seed a pending entry so the state check passes.
        $state = 'test-state-nonce';
        $this->session['clinical_copilot_smart']['pending'][self::PID] = [
            'code_verifier' => 'test-verifier',
            'state'         => $state,
        ];

        $tokens = $launcher->exchangeCode('code-abc', $state, self::ISS, self::PID);

        self::assertSame(self::ACCESS_TOKEN, $tokens['access_token']);
        self::assertSame(self::REFRESH_TOKEN, $tokens['refresh_token']);
        self::assertSame(3600, $tokens['expires_in']);
    }

    public function testExchangeCodeThrowsOnStateMismatch(): void
    {
        $launcher = $this->makeLauncher(getResponse: self::DISCOVERY);

        $this->session['clinical_copilot_smart']['pending'][self::PID] = [
            'code_verifier' => 'verifier',
            'state'         => 'correct-state',
        ];

        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches('/state mismatch/i');
        $launcher->exchangeCode('code', 'wrong-state', self::ISS, self::PID);
    }

    public function testExchangeCodeThrowsWhenNoPendingEntry(): void
    {
        $launcher = $this->makeLauncher(getResponse: self::DISCOVERY);
        // No pending entry seeded — simulates CSRF or replay.
        $this->expectException(\RuntimeException::class);
        $launcher->exchangeCode('code', 'state', self::ISS, self::PID);
    }

    public function testExchangeCodeThrowsWhenTokenMissing(): void
    {
        $launcher = $this->makeLauncher(
            getResponse:  self::DISCOVERY,
            postResponse: ['error' => 'invalid_grant']  // no access_token
        );

        $state = 'state-nonce';
        $this->session['clinical_copilot_smart']['pending'][self::PID] = [
            'code_verifier' => 'verifier',
            'state'         => $state,
        ];

        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessageMatches('/access_token absent/i');
        $launcher->exchangeCode('code', $state, self::ISS, self::PID);
    }

    // ─── Tests — getAccessToken() ─────────────────────────────────────────────

    public function testGetAccessTokenReturnsNullWhenNoTokenStored(): void
    {
        $launcher = $this->makeLauncher();
        self::assertNull($launcher->getAccessToken(self::PID));
    }

    public function testGetAccessTokenReturnsStoredToken(): void
    {
        $launcher = $this->makeLauncher(
            getResponse:  self::DISCOVERY,
            postResponse: [
                'access_token'  => self::ACCESS_TOKEN,
                'refresh_token' => self::REFRESH_TOKEN,
                'expires_in'    => 3600,
            ]
        );

        $state = 'some-state';
        $this->session['clinical_copilot_smart']['pending'][self::PID] = [
            'code_verifier' => 'verifier',
            'state'         => $state,
        ];
        $launcher->exchangeCode('code', $state, self::ISS, self::PID);

        self::assertSame(self::ACCESS_TOKEN, $launcher->getAccessToken(self::PID));
    }

    public function testGetAccessTokenReturnsNullWhenExpired(): void
    {
        $launcher = $this->makeLauncher();

        // Inject an already-expired token directly into the session.
        $this->session['clinical_copilot_smart']['tokens'][self::PID] = [
            'access_token'  => self::ACCESS_TOKEN,
            'refresh_token' => null,
            'expires_in'    => 1,
            'issued_at'     => time() - 600,  // issued 10 minutes ago
            'patient_id'    => self::PID,
        ];

        self::assertNull($launcher->getAccessToken(self::PID));
    }

    // ─── Tests — clearForPatient() ────────────────────────────────────────────

    public function testClearForPatientRemovesTokens(): void
    {
        $launcher = $this->makeLauncher();

        $this->session['clinical_copilot_smart']['tokens'][self::PID] = [
            'access_token' => self::ACCESS_TOKEN,
            'refresh_token' => null,
            'expires_in'   => 3600,
            'issued_at'    => time(),
            'patient_id'   => self::PID,
        ];

        $launcher->clearForPatient(self::PID);

        self::assertArrayNotHasKey(
            self::PID,
            $this->session['clinical_copilot_smart']['tokens'] ?? [],
            'clearForPatient() should remove the token for that patient.'
        );
    }

    public function testClearForPatientRemovesPending(): void
    {
        $launcher = $this->makeLauncher();

        $this->session['clinical_copilot_smart']['pending'][self::PID] = [
            'code_verifier' => 'v',
            'state'         => 's',
        ];

        $launcher->clearForPatient(self::PID);

        self::assertArrayNotHasKey(
            self::PID,
            $this->session['clinical_copilot_smart']['pending'] ?? [],
            'clearForPatient() should also clear pending state.'
        );
    }

    // ─── Tests — hasValidToken() ──────────────────────────────────────────────

    public function testHasValidTokenReturnsFalseWithoutToken(): void
    {
        $launcher = $this->makeLauncher();
        self::assertFalse($launcher->hasValidToken(self::PID));
    }

    public function testHasValidTokenReturnsTrueWithFreshToken(): void
    {
        $launcher = $this->makeLauncher();
        $this->session['clinical_copilot_smart']['tokens'][self::PID] = [
            'access_token'  => self::ACCESS_TOKEN,
            'refresh_token' => null,
            'expires_in'    => 3600,
            'issued_at'     => time(),
            'patient_id'    => self::PID,
        ];

        self::assertTrue($launcher->hasValidToken(self::PID));
    }

    // ─── Tests — refreshToken() ───────────────────────────────────────────────

    public function testRefreshTokenReturnsNewAccessToken(): void
    {
        $newToken = 'new-access-token-999';
        $launcher = $this->makeLauncher(
            getResponse:  self::DISCOVERY,
            postResponse: [
                'access_token'  => $newToken,
                'refresh_token' => self::REFRESH_TOKEN,
                'expires_in'    => 3600,
            ]
        );

        $this->session['clinical_copilot_smart']['tokens'][self::PID] = [
            'access_token'  => self::ACCESS_TOKEN,
            'refresh_token' => self::REFRESH_TOKEN,
            'expires_in'    => 3600,
            'issued_at'     => time() - 4000,  // expired
            'patient_id'    => self::PID,
        ];

        $result = $launcher->refreshToken(self::PID, self::ISS);
        self::assertSame($newToken, $result);
    }

    public function testRefreshTokenThrowsWhenNoRefreshTokenAvailable(): void
    {
        $launcher = $this->makeLauncher();
        // No token in session at all
        $this->expectException(\RuntimeException::class);
        $launcher->refreshToken(self::PID, self::ISS);
    }
}
