/**
 * Pre-deploy orchestration for payment resources.
 *
 * Runs BEFORE CDK synth to create/update credential providers (which hold secrets
 * and cannot be managed via CloudFormation). PaymentManager, PaymentConnector, and
 * IAM roles are now managed by CDK constructs in the vended stack template.
 */
import { SecureCredentials, readEnvFile } from '../../../lib';
import type { AgentCoreProjectSpec } from '../../../schema';
import {
  createPaymentCredentialProvider,
  deletePaymentConnector,
  deletePaymentCredentialProvider,
  deletePaymentManager,
  getPaymentCredentialProvider,
  listPaymentConnectors,
  updatePaymentCredentialProvider,
} from '../../aws/agentcore-payments';
import { isNoCredentialsError, isQuotaExceededError } from '../../errors';
import { getAwsLoginGuidance } from '../../external-requirements/checks';
import {
  computePaymentCredentialEnvVarNames,
  computeStripePrivyCredentialEnvVarNames,
} from '../../primitives/credential-utils';
import type { PaymentPreDeployResult } from './payment-types';
import { existsSync } from 'fs';
import { join } from 'path';

// ============================================================================
// Types
// ============================================================================

export interface SetupPaymentResourcesOptions {
  projectSpec: AgentCoreProjectSpec;
  configBaseDir: string;
  region: string;
  accountId: string;
  runtimeCredentials?: SecureCredentials;
}

// ============================================================================
// Main Function
// ============================================================================

/**
 * Set up payment credential providers for all payment managers in the project spec.
 * Runs BEFORE CDK synth.
 *
 * Only creates/updates PaymentCredentialProviders (which hold secrets).
 * PaymentManager, PaymentConnector, and IAM roles are managed by CDK constructs.
 */
export async function setupPaymentResources(options: SetupPaymentResourcesOptions): Promise<PaymentPreDeployResult> {
  const { projectSpec, configBaseDir, region, runtimeCredentials } = options;

  const result: PaymentPreDeployResult = {
    credentialProviders: {},
    hasErrors: false,
    errors: [],
  };

  if (projectSpec.payments.length === 0) {
    return result;
  }

  // Verify .env.local exists before attempting credential resolution
  const envFilePath = join(configBaseDir, '.env.local');
  if (!existsSync(envFilePath)) {
    const expectedVars: string[] = [];
    for (const payment of projectSpec.payments) {
      for (const connector of payment.connectors) {
        if (connector.provider === 'StripePrivy') {
          const vars = computeStripePrivyCredentialEnvVarNames(connector.credentialName);
          expectedVars.push(vars.appId, vars.appSecret, vars.authorizationPrivateKey, vars.authorizationId);
        } else {
          const vars = computePaymentCredentialEnvVarNames(connector.credentialName);
          expectedVars.push(vars.apiKeyId, vars.apiKeySecret, vars.walletSecret);
        }
      }
    }
    const varList =
      expectedVars.length > 0 ? `\n\nRequired variables:\n${expectedVars.map(v => `  ${v}`).join('\n')}` : '';
    return {
      hasErrors: true,
      errors: [
        `agentcore/.env.local not found. Payment connectors require credential environment variables.${varList}\n\nTo fix: create agentcore/.env.local with the variables above, or re-run 'agentcore add payment-connector --manager <name>' to enter credentials interactively.`,
      ],
      credentialProviders: {},
    };
  }

  // Read env vars and merge with runtime credentials
  const envVars = await readEnvFile(configBaseDir);
  const envCredentials = SecureCredentials.fromEnvVars(envVars);
  const allCredentials = runtimeCredentials ? envCredentials.merge(runtimeCredentials) : envCredentials;

  for (const payment of projectSpec.payments) {
    for (const connector of payment.connectors) {
      try {
        const credentialName = connector.credentialName;
        const credential = projectSpec.credentials.find(
          c => c.name === credentialName && c.authorizerType === 'PaymentCredentialProvider'
        );
        if (!credential) {
          result.hasErrors = true;
          result.errors.push(
            `Payment manager "${payment.name}" connector "${connector.name}" references credential "${credentialName}" which is not a PaymentCredentialProvider`
          );
          continue;
        }

        const credentialProviderArn = await createOrUpdateCredentialProvider({
          connector,
          credential,
          region,
          credentials: allCredentials,
        });

        result.credentialProviders[credentialName] = {
          credentialProviderArn,
          credentialProviderName: credentialName,
        };
      } catch (error) {
        let errorMessage: string;
        if (isNoCredentialsError(error)) {
          errorMessage = `AWS credentials not found. ${await getAwsLoginGuidance()}`;
        } else if (isQuotaExceededError(error)) {
          errorMessage = `Service quota exceeded. Delete unused credential providers, or request a limit increase via the AWS Service Quotas console.`;
        } else {
          errorMessage = error instanceof Error ? error.message : String(error);
        }
        result.hasErrors = true;
        result.errors.push(`Credential provider for "${connector.name}": ${errorMessage}`);
      }
    }
  }

  return result;
}

// ============================================================================
// Credential Provider Helper
// ============================================================================

interface CreateOrUpdateCredentialProviderOptions {
  connector: AgentCoreProjectSpec['payments'][number]['connectors'][number];
  credential: AgentCoreProjectSpec['credentials'][number];
  region: string;
  credentials: SecureCredentials;
}

async function createOrUpdateCredentialProvider(options: CreateOrUpdateCredentialProviderOptions): Promise<string> {
  const { connector, credential, region, credentials } = options;
  const vendor = connector.provider ?? 'CoinbaseCDP';

  let credProviderOptions: Parameters<typeof createPaymentCredentialProvider>[0];

  if (vendor === 'StripePrivy') {
    const envVarNames = computeStripePrivyCredentialEnvVarNames(credential.name);
    const appId = credentials.get(envVarNames.appId);
    const appSecret = credentials.get(envVarNames.appSecret);
    const authorizationPrivateKey = credentials.get(envVarNames.authorizationPrivateKey);
    const authorizationId = credentials.get(envVarNames.authorizationId);

    if (!appId || !appSecret || !authorizationPrivateKey || !authorizationId) {
      const missing = [
        !appId && envVarNames.appId,
        !appSecret && envVarNames.appSecret,
        !authorizationPrivateKey && envVarNames.authorizationPrivateKey,
        !authorizationId && envVarNames.authorizationId,
      ].filter(Boolean);
      throw new Error(
        `Missing StripePrivy credentials for connector "${connector.name}" in agentcore/.env.local: ${missing.join(', ')}`
      );
    }

    credProviderOptions = {
      region,
      name: credential.name,
      vendor: 'StripePrivy',
      appId,
      appSecret,
      authorizationPrivateKey,
      authorizationId,
    };
  } else {
    const envVarNames = computePaymentCredentialEnvVarNames(credential.name);
    const apiKeyId = credentials.get(envVarNames.apiKeyId);
    const apiKeySecret = credentials.get(envVarNames.apiKeySecret);
    const walletSecret = credentials.get(envVarNames.walletSecret);

    if (!apiKeyId || !apiKeySecret || !walletSecret) {
      const missing = [
        !apiKeyId && envVarNames.apiKeyId,
        !apiKeySecret && envVarNames.apiKeySecret,
        !walletSecret && envVarNames.walletSecret,
      ].filter(Boolean);
      throw new Error(
        `Missing CDP credentials for connector "${connector.name}" in agentcore/.env.local: ${missing.join(', ')}`
      );
    }

    credProviderOptions = {
      region,
      name: credential.name,
      vendor: 'CoinbaseCDP',
      apiKeyId,
      apiKeySecret,
      walletSecret,
    };
  }

  const existingProvider = await getPaymentCredentialProvider({ region, name: credential.name });
  if (existingProvider) {
    const updateResult = await updatePaymentCredentialProvider(credProviderOptions);
    return updateResult.credentialProviderArn;
  }
  const createResult = await createPaymentCredentialProvider(credProviderOptions);
  return createResult.credentialProviderArn;
}

/**
 * Check if the project has any payment managers that need setup.
 */
export function hasPaymentManagers(projectSpec: AgentCoreProjectSpec): boolean {
  return projectSpec.payments.length > 0;
}

// ============================================================================
// Migration: Delete Imperative Resources Before CFN Deploy
// ============================================================================

export interface MigratePaymentResourcesOptions {
  region: string;
  oldPaymentState: Record<
    string,
    {
      managerId: string;
      connectors?: Record<string, { connectorId: string; credentialProviderArn: string }>;
      processPaymentRoleArn: string;
      resourceRetrievalRoleArn: string;
      roleCreatedByCli?: boolean;
    }
  >;
}

/**
 * Delete imperative payment resources to prepare for CFN migration.
 * Must run BEFORE CDK deploy because CFN will fail with AlreadyExists if
 * a PaymentManager with the same name exists.
 *
 * Deletion order: connectors first, then manager, then IAM roles.
 */
export async function migratePaymentResources(options: MigratePaymentResourcesOptions): Promise<{
  success: boolean;
  errors: string[];
}> {
  const { region, oldPaymentState } = options;
  const errors: string[] = [];

  for (const [name, state] of Object.entries(oldPaymentState)) {
    // Delete all connectors first (must be deleted before manager)
    for (const [connName, conn] of Object.entries(state.connectors ?? {})) {
      try {
        await deletePaymentConnector({
          region,
          paymentManagerId: state.managerId,
          paymentConnectorId: conn.connectorId,
        });
      } catch (connErr) {
        const msg = connErr instanceof Error ? connErr.message : String(connErr);
        if (!msg.includes('404') && !msg.includes('NotFound')) {
          errors.push(`Failed to delete connector '${connName}' for payment '${name}': ${msg}`);
        }
      }
    }

    // Delete manager
    try {
      await deletePaymentManager({ region, paymentManagerId: state.managerId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('404') && !msg.includes('NotFound')) {
        errors.push(`Failed to delete manager for payment '${name}': ${msg}`);
      }
    }

    // Delete IAM roles if CLI created them
    if (state.roleCreatedByCli) {
      const { deletePaymentRoles } = await import('./payment-iam');
      try {
        await deletePaymentRoles({
          region,
          processPaymentRoleArn: state.processPaymentRoleArn,
          resourceRetrievalRoleArn: state.resourceRetrievalRoleArn,
          roleCreatedByCli: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to delete IAM roles for payment '${name}': ${msg}`);
      }
    }
  }

  return { success: errors.length === 0, errors };
}

/**
 * Detect if migration is needed by checking deployed-state for old imperative entries.
 */
export function shouldMigratePayments(existingPayments?: Record<string, { roleCreatedByCli?: boolean }>): boolean {
  if (!existingPayments) return false;
  return Object.values(existingPayments).some(p => p.roleCreatedByCli === true);
}

// ============================================================================
// Cleanup (CredentialProvider only)
// ============================================================================

/**
 * Clean up imperative payment credential providers during teardown.
 * Manager/Connector/IAM roles are handled by CFN stack deletion.
 */
export async function cleanupPaymentCredentialProviders(options: {
  region: string;
  payments: Record<
    string,
    {
      connectors?: Record<string, { credentialProviderArn: string }>;
      roleCreatedByCli?: boolean;
    }
  >;
}): Promise<void> {
  const { region, payments } = options;

  for (const [name, state] of Object.entries(payments)) {
    // Only clean up credential providers — CFN handles manager/connector/roles
    for (const [connName, conn] of Object.entries(state.connectors ?? {})) {
      const credName = conn.credentialProviderArn.split('/').pop() ?? '';
      if (credName) {
        try {
          await deletePaymentCredentialProvider({ region, name: credName });
        } catch (credErr) {
          const msg = credErr instanceof Error ? credErr.message : String(credErr);
          if (!msg.includes('404') && !msg.includes('NotFound')) {
            console.warn(
              `Failed to delete credential provider for connector '${connName}' (payment '${name}'): ${msg}`
            );
          }
        }
      }
    }

    // If this is an old imperative deployment (pre-CFN migration), also clean up manager/connector/roles
    if (state.roleCreatedByCli) {
      const fullState = state as {
        managerId: string;
        connectors?: Record<string, { connectorId: string; credentialProviderArn: string }>;
        processPaymentRoleArn: string;
        resourceRetrievalRoleArn: string;
        roleCreatedByCli: boolean;
      };
      await cleanupImperativePayment(region, name, fullState);
    }
  }
}

/**
 * Clean up a single payment's imperative AWS resources (connectors, manager, roles).
 * Used for backward compat teardown of pre-migration deployments.
 */
async function cleanupImperativePayment(
  region: string,
  name: string,
  state: {
    managerId: string;
    connectors?: Record<string, { connectorId: string; credentialProviderArn: string }>;
    processPaymentRoleArn: string;
    resourceRetrievalRoleArn: string;
    roleCreatedByCli: boolean;
  }
): Promise<void> {
  const { deletePaymentRoles } = await import('./payment-iam');

  // Delete connectors
  for (const [connName, conn] of Object.entries(state.connectors ?? {})) {
    try {
      await deletePaymentConnector({
        region,
        paymentManagerId: state.managerId,
        paymentConnectorId: conn.connectorId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('404') && !msg.includes('NotFound')) {
        console.warn(`Failed to delete connector '${connName}' for payment '${name}': ${msg}`);
      }
    }
  }

  // Delete manager
  try {
    await deletePaymentManager({ region, paymentManagerId: state.managerId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('404') && !msg.includes('NotFound')) {
      console.warn(`Failed to delete manager for payment '${name}': ${msg}`);
    }
  }

  // Delete IAM roles
  await deletePaymentRoles({
    region,
    processPaymentRoleArn: state.processPaymentRoleArn,
    resourceRetrievalRoleArn: state.resourceRetrievalRoleArn,
    roleCreatedByCli: true,
  });
}

// Re-export for use in legacy cleanup during orphan reconciliation
export { listPaymentConnectors, deletePaymentConnector, deletePaymentManager, deletePaymentCredentialProvider };
