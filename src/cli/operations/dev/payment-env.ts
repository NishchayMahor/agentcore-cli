import { ConfigIO } from '../../../lib/index.js';

export async function getPaymentEnvVars(): Promise<Record<string, string>> {
  const configIO = new ConfigIO();
  const envVars: Record<string, string> = {};

  try {
    const deployedState = await configIO.readDeployedState();
    const projectSpec = await configIO.readProjectSpec().catch(() => null);

    // Iterate all targets (not just 'default')
    for (const target of Object.values(deployedState?.targets ?? {})) {
      const payments = target?.resources?.payments ?? {};

      for (const [name, payment] of Object.entries(payments)) {
        if (!payment.managerArn) continue;
        const sanitized = name.toUpperCase().replace(/-/g, '_');
        envVars[`AGENTCORE_PAYMENT_${sanitized}_MANAGER_ARN`] = payment.managerArn;
        if (payment.processPaymentRoleArn) {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_PROCESS_PAYMENT_ROLE_ARN`] = payment.processPaymentRoleArn;
        }

        const connectorEntries = Object.entries(payment.connectors ?? {});

        // Per-connector env vars
        for (const [connName, conn] of connectorEntries) {
          const connSanitized = connName.toUpperCase().replace(/-/g, '_');
          envVars[`AGENTCORE_PAYMENT_${sanitized}_${connSanitized}_CONNECTOR_ID`] = conn.connectorId;
          if (conn.credentialProviderName) {
            envVars[`AGENTCORE_PAYMENT_${sanitized}_${connSanitized}_CREDENTIAL_PROVIDER_NAME`] =
              conn.credentialProviderName;
          }
        }

        // Convenience: also expose first connector at manager level for single-connector setups
        const firstConnector = connectorEntries[0]?.[1];
        if (firstConnector) {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_CONNECTOR_ID`] = firstConnector.connectorId;
          if (firstConnector.credentialProviderName) {
            envVars[`AGENTCORE_PAYMENT_${sanitized}_CREDENTIAL_PROVIDER_NAME`] = firstConnector.credentialProviderName;
          }
        }

        // Payment config env vars (parity with CDK stack injection)
        if (payment.autoPayment !== undefined) {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_AUTO_PAYMENT`] = String(payment.autoPayment);
        }
        if (payment.paymentToolAllowlist && payment.paymentToolAllowlist.length > 0) {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_TOOL_ALLOWLIST`] = payment.paymentToolAllowlist.join(',');
        }
        if (payment.networkPreferences && payment.networkPreferences.length > 0) {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_NETWORK_PREFERENCES`] = payment.networkPreferences.join(',');
        }

        // Auth mode from project spec (mirrors CDK injection)
        const paymentSpec = projectSpec?.payments?.find((p: { name: string }) => p.name === name) as
          | { authorizerType?: string }
          | undefined;
        if (paymentSpec?.authorizerType === 'CUSTOM_JWT') {
          envVars[`AGENTCORE_PAYMENT_${sanitized}_AUTH_MODE`] = 'bearer';
        }
      }
    }
  } catch {
    // No deployed state or project spec issue — skip payment env vars
  }

  return envVars;
}
