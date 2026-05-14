import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockReadDeployedState, mockReadProjectSpec } = vi.hoisted(() => ({
  mockReadDeployedState: vi.fn(),
  mockReadProjectSpec: vi.fn(),
}));

vi.mock('../../../../lib/index.js', () => ({
  ConfigIO: class {
    readDeployedState = mockReadDeployedState;
    readProjectSpec = mockReadProjectSpec;
  },
}));

const { getPaymentEnvVars } = await import('../payment-env.js');

describe('getPaymentEnvVars', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty object when readDeployedState throws', async () => {
    mockReadDeployedState.mockRejectedValue(new Error('not found'));
    const result = await getPaymentEnvVars();
    expect(result).toEqual({});
  });

  it('generates MANAGER_ARN, PROCESS_PAYMENT_ROLE_ARN, and CONNECTOR_ID for a single manager', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'my-payment': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/my-payment',
                processPaymentRoleArn: 'arn:aws:iam::123:role/ProcessPaymentRole',
                connectors: {
                  'coinbase-connector': {
                    connectorId: 'conn-abc123',
                    credentialProviderName: 'my-cdp-cred',
                  },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({ payments: [] });

    const result = await getPaymentEnvVars();

    expect(result).toEqual({
      AGENTCORE_PAYMENT_MY_PAYMENT_MANAGER_ARN: 'arn:aws:bedrock:us-east-1:123:payment-manager/my-payment',
      AGENTCORE_PAYMENT_MY_PAYMENT_PROCESS_PAYMENT_ROLE_ARN: 'arn:aws:iam::123:role/ProcessPaymentRole',
      AGENTCORE_PAYMENT_MY_PAYMENT_COINBASE_CONNECTOR_CONNECTOR_ID: 'conn-abc123',
      AGENTCORE_PAYMENT_MY_PAYMENT_COINBASE_CONNECTOR_CREDENTIAL_PROVIDER_NAME: 'my-cdp-cred',
      // Convenience alias (first connector)
      AGENTCORE_PAYMENT_MY_PAYMENT_CONNECTOR_ID: 'conn-abc123',
      AGENTCORE_PAYMENT_MY_PAYMENT_CREDENTIAL_PROVIDER_NAME: 'my-cdp-cred',
    });
  });

  it('injects AUTH_MODE=bearer when authorizerType is CUSTOM_JWT', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'jwt-payment': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/jwt-payment',
                connectors: {
                  'my-conn': { connectorId: 'conn-jwt' },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({
      payments: [{ name: 'jwt-payment', authorizerType: 'CUSTOM_JWT' }],
    });

    const result = await getPaymentEnvVars();

    expect(result.AGENTCORE_PAYMENT_JWT_PAYMENT_AUTH_MODE).toBe('bearer');
  });

  it('does NOT inject AUTH_MODE when authorizerType is AWS_IAM', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'iam-payment': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/iam-payment',
                connectors: {
                  'my-conn': { connectorId: 'conn-iam' },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({
      payments: [{ name: 'iam-payment', authorizerType: 'AWS_IAM' }],
    });

    const result = await getPaymentEnvVars();

    expect(result).not.toHaveProperty('AGENTCORE_PAYMENT_IAM_PAYMENT_AUTH_MODE');
  });

  it('generates per-connector vars and convenience first-connector alias for multiple connectors', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'multi-pay': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/multi-pay',
                connectors: {
                  'connector-one': {
                    connectorId: 'conn-001',
                    credentialProviderName: 'cred-one',
                  },
                  'connector-two': {
                    connectorId: 'conn-002',
                    credentialProviderName: 'cred-two',
                  },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({ payments: [] });

    const result = await getPaymentEnvVars();

    // Per-connector vars for both
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CONNECTOR_ONE_CONNECTOR_ID).toBe('conn-001');
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CONNECTOR_ONE_CREDENTIAL_PROVIDER_NAME).toBe('cred-one');
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CONNECTOR_TWO_CONNECTOR_ID).toBe('conn-002');
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CONNECTOR_TWO_CREDENTIAL_PROVIDER_NAME).toBe('cred-two');
    // Convenience alias points to first connector
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CONNECTOR_ID).toBe('conn-001');
    expect(result.AGENTCORE_PAYMENT_MULTI_PAY_CREDENTIAL_PROVIDER_NAME).toBe('cred-one');
  });

  it('does not inject PROCESS_PAYMENT_ROLE_ARN when it is missing', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'no-role-pay': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/no-role-pay',
                connectors: {
                  'my-conn': { connectorId: 'conn-norole' },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({ payments: [] });

    const result = await getPaymentEnvVars();

    expect(result).not.toHaveProperty('AGENTCORE_PAYMENT_NO_ROLE_PAY_PROCESS_PAYMENT_ROLE_ARN');
    // Ensure no "undefined" string values leaked in
    for (const value of Object.values(result)) {
      expect(value).not.toBe('undefined');
    }
  });

  it('injects autoPayment, paymentToolAllowlist, and networkPreferences when set', async () => {
    mockReadDeployedState.mockResolvedValue({
      targets: {
        default: {
          resources: {
            payments: {
              'config-pay': {
                managerArn: 'arn:aws:bedrock:us-east-1:123:payment-manager/config-pay',
                autoPayment: true,
                paymentToolAllowlist: ['pay_tool_a', 'pay_tool_b'],
                networkPreferences: ['eip155:84532', 'eip155:1'],
                connectors: {
                  'my-conn': { connectorId: 'conn-cfg' },
                },
              },
            },
          },
        },
      },
    });
    mockReadProjectSpec.mockResolvedValue({ payments: [] });

    const result = await getPaymentEnvVars();

    expect(result.AGENTCORE_PAYMENT_CONFIG_PAY_AUTO_PAYMENT).toBe('true');
    expect(result.AGENTCORE_PAYMENT_CONFIG_PAY_TOOL_ALLOWLIST).toBe('pay_tool_a,pay_tool_b');
    expect(result.AGENTCORE_PAYMENT_CONFIG_PAY_NETWORK_PREFERENCES).toBe('eip155:84532,eip155:1');
  });
});
