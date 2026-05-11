/**
 * Pre-deploy orchestration for payment resources.
 *
 * Runs BEFORE CDK synth to create credential providers, IAM roles,
 * payment managers, and connectors for each payment manager in the spec.
 */
import { existsSync } from 'fs';
import { join } from 'path';
import { SecureCredentials, readEnvFile } from '../../../lib';
import type { AgentCoreProjectSpec } from '../../../schema';
import {
  createPaymentConnector,
  createPaymentCredentialProvider,
  createPaymentManager,
  deletePaymentConnector,
  deletePaymentCredentialProvider,
  deletePaymentManager,
  generateClientToken,
  getPaymentCredentialProvider,
  listPaymentConnectors,
  listPaymentManagers,
  updatePaymentCredentialProvider,
} from '../../aws/agentcore-payments';
import { isNoCredentialsError, isQuotaExceededError } from '../../errors';
import { getAwsLoginGuidance } from '../../external-requirements/checks';
import {
  computePaymentCredentialEnvVarNames,
  computeStripePrivyCredentialEnvVarNames,
} from '../../primitives/credential-utils';
import { ensureProcessPaymentRole, ensureResourceRetrievalRole } from './payment-iam';
import type { PaymentDeployResult, PaymentManagerResult } from './payment-types';

// ============================================================================
// Types
// ============================================================================

export interface SetupPaymentResourcesOptions {
  projectSpec: AgentCoreProjectSpec;
  configBaseDir: string;
  region: string;
  accountId: string;
  /** Runtime credentials that override .env.local values (not persisted to disk) */
  runtimeCredentials?: SecureCredentials;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Find an existing payment manager by name.
 * Paginates through all managers to find a name match.
 */
async function findManagerByName(
  region: string,
  name: string
): Promise<{ paymentManagerId: string; paymentManagerArn: string } | null> {
  let nextToken: string | undefined;
  do {
    const result = await listPaymentManagers({ region, maxResults: 100, nextToken });
    for (const manager of result.paymentManagers) {
      if (manager.name === name) {
        return {
          paymentManagerId: manager.paymentManagerId,
          paymentManagerArn: manager.paymentManagerArn,
        };
      }
    }
    nextToken = result.nextToken;
  } while (nextToken);
  return null;
}

/**
 * Find an existing payment connector by name within a manager.
 */
async function findConnectorByName(
  region: string,
  paymentManagerId: string,
  name: string
): Promise<{ paymentConnectorId: string } | null> {
  let nextToken: string | undefined;
  do {
    const result = await listPaymentConnectors({ region, paymentManagerId, maxResults: 100, nextToken });
    for (const connector of result.paymentConnectors) {
      if (connector.name === name) {
        return { paymentConnectorId: connector.paymentConnectorId };
      }
    }
    nextToken = result.nextToken;
  } while (nextToken);
  return null;
}

// ============================================================================
// Main Function
// ============================================================================

/**
 * Set up payment resources for all payment managers in the project spec.
 * Runs BEFORE CDK synth.
 *
 * For each payment manager:
 * 1. Read CDP secrets from .env.local
 * 2. Create/update PaymentCredentialProvider
 * 3. Create IAM roles (ProcessPayment + ResourceRetrieval)
 * 4. Create PaymentManager (if not exists, skip if exists)
 * 5. Create PaymentConnector (if not exists, skip if exists)
 */
export async function setupPaymentResources(options: SetupPaymentResourcesOptions): Promise<PaymentDeployResult> {
  const { projectSpec, configBaseDir, region, accountId, runtimeCredentials } = options;

  const result: PaymentDeployResult = {
    managers: {},
    hasErrors: false,
    errors: [],
  };

  // Set up each payment manager from the spec (skip if no payments defined)
  if (projectSpec.payments.length > 0) {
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
      const varList = expectedVars.length > 0
        ? `\n\nRequired variables:\n${expectedVars.map(v => `  ${v}`).join('\n')}`
        : '';
      return {
        hasErrors: true,
        errors: [
          `agentcore/.env.local not found. Payment connectors require credential environment variables.${varList}\n\nTo fix: create agentcore/.env.local with the variables above, or re-run 'agentcore add payment-connector --manager <name>' to enter credentials interactively.`,
        ],
        managers: {},
      };
    }

    // Read env vars and merge with runtime credentials
    const envVars = await readEnvFile(configBaseDir);
    const envCredentials = SecureCredentials.fromEnvVars(envVars);
    const allCredentials = runtimeCredentials ? envCredentials.merge(runtimeCredentials) : envCredentials;

    for (const payment of projectSpec.payments) {
      try {
        const managerResult = await setupSinglePaymentManager({
          payment,
          projectSpec,
          region,
          accountId,
          credentials: allCredentials,
        });
        result.managers[payment.name] = managerResult;
      } catch (error) {
        let errorMessage: string;
        if (isNoCredentialsError(error)) {
          errorMessage = `AWS credentials not found. ${await getAwsLoginGuidance()}`;
        } else if (isQuotaExceededError(error)) {
          errorMessage = `Service quota exceeded. Delete unused payment managers or credential providers, or request a limit increase via the AWS Service Quotas console.`;
        } else {
          errorMessage = error instanceof Error ? error.message : String(error);
        }

        result.hasErrors = true;
        result.errors.push(`Payment manager "${payment.name}": ${errorMessage}`);
      }
    }
  }

  // Reconcile orphans: clean up payments in deployed-state but not in spec
  try {
    const { ConfigIO } = await import('../../../lib');
    const configIO = new ConfigIO({ baseDir: configBaseDir });
    const deployedState = await configIO.readDeployedState().catch(() => undefined);
    if (deployedState) {
      const targetNames = Object.keys(deployedState.targets);
      for (const targetName of targetNames) {
        const existingPayments = deployedState.targets[targetName]?.resources?.payments;
        if (!existingPayments) continue;

        const specNames = new Set(projectSpec.payments.map(p => p.name));
        for (const [name, state] of Object.entries(existingPayments)) {
          if (!specNames.has(name)) {
            console.info(`Removing orphaned payment resources for '${name}'...`);
            try {
              await cleanupSinglePayment(region, name, {
                managerId: state.managerId,
                connectors: state.connectors,
                processPaymentRoleArn: state.processPaymentRoleArn,
                resourceRetrievalRoleArn: state.resourceRetrievalRoleArn,
                roleCreatedByCli: state.roleCreatedByCli,
              });
              delete existingPayments[name];
            } catch (err) {
              console.warn(
                `Failed to clean up orphaned payment '${name}': ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }

        // Persist updated state with orphans removed
        deployedState.targets[targetName]!.resources!.payments = existingPayments;
        await configIO.writeDeployedState(deployedState);
      }
    }
  } catch {
    // Best-effort orphan reconciliation -- don't fail the deploy
  }

  return result;
}

// ============================================================================
// Single Manager Setup
// ============================================================================

interface SetupSingleManagerOptions {
  payment: AgentCoreProjectSpec['payments'][number];
  projectSpec: AgentCoreProjectSpec;
  region: string;
  accountId: string;
  credentials: SecureCredentials;
}

async function setupSinglePaymentManager(options: SetupSingleManagerOptions): Promise<PaymentManagerResult> {
  const { payment, projectSpec, region, accountId, credentials } = options;

  if (payment.connectors.length === 0) {
    throw new Error(
      `Payment manager "${payment.name}" has no connectors. Add a connector with \`agentcore add payment-connector --manager ${payment.name}\``
    );
  }

  // 1. Create IAM roles (shared across all connectors)
  const [processPaymentRole, resourceRetrievalRole] = await Promise.all([
    ensureProcessPaymentRole({ region, projectName: projectSpec.name, accountId }),
    ensureResourceRetrievalRole({ region, projectName: projectSpec.name, accountId }),
  ]);

  // 2. Create PaymentManager (skip if exists), passing authorizerType/authorizerConfiguration
  let managerId: string;
  let managerArn: string;

  const existingManager = await findManagerByName(region, payment.name);
  if (existingManager) {
    managerId = existingManager.paymentManagerId;
    managerArn = existingManager.paymentManagerArn;
  } else {
    const managerResult = await createPaymentManager({
      region,
      name: payment.name,
      description: payment.description,
      authorizerType: payment.authorizerType,
      authorizerConfiguration: payment.authorizerConfiguration,
      roleArn: resourceRetrievalRole.roleArn,
      clientToken: generateClientToken(),
    });
    managerId = managerResult.paymentManagerId;
    managerArn = managerResult.paymentManagerArn;
  }

  // 3. For each connector: resolve credentials, create/update credential provider, create connector
  const connectorResults: Record<
    string,
    { connectorId: string; credentialProviderArn: string; credentialProviderName: string }
  > = {};

  for (const connector of payment.connectors) {
    const credentialName = connector.credentialName;
    const credential = projectSpec.credentials.find(
      c => c.name === credentialName && c.authorizerType === 'PaymentCredentialProvider'
    );
    if (!credential) {
      throw new Error(
        `Payment manager "${payment.name}" connector "${connector.name}" references credential "${credentialName}" which is not a PaymentCredentialProvider`
      );
    }

    // Resolve credentials based on provider type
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

    // Create or update PaymentCredentialProvider
    const existingProvider = await getPaymentCredentialProvider({ region, name: credential.name });
    let credentialProviderArn: string;

    if (existingProvider) {
      const updateResult = await updatePaymentCredentialProvider(credProviderOptions);
      credentialProviderArn = updateResult.credentialProviderArn;
    } else {
      const createResult = await createPaymentCredentialProvider(credProviderOptions);
      credentialProviderArn = createResult.credentialProviderArn;
    }

    // Create PaymentConnector (skip if exists)
    const existingConnector = await findConnectorByName(region, managerId, connector.name);
    let connectorId: string;

    if (existingConnector) {
      connectorId = existingConnector.paymentConnectorId;
    } else {
      const connectorResult = await createPaymentConnector({
        region,
        paymentManagerId: managerId,
        name: connector.name,
        description: `Connector for ${payment.name} ${connector.name}`,
        credentialProviderArn,
        clientToken: generateClientToken(),
        vendor,
      });
      connectorId = connectorResult.paymentConnectorId;
    }

    connectorResults[connector.name] = {
      connectorId,
      credentialProviderArn,
      credentialProviderName: credentialName,
    };
  }

  const result: PaymentManagerResult = {
    managerId,
    managerArn,
    connectors: connectorResults,
    processPaymentRoleArn: processPaymentRole.roleArn,
    resourceRetrievalRoleArn: resourceRetrievalRole.roleArn,
    roleCreatedByCli: true,
  };

  if (payment.autoPayment !== undefined) {
    result.autoPayment = payment.autoPayment;
  }
  if (payment.paymentToolAllowlist) {
    result.paymentToolAllowlist = payment.paymentToolAllowlist;
  }
  if (payment.networkPreferences) {
    result.networkPreferences = payment.networkPreferences;
  }

  return result;
}

/**
 * Check if the project has any payment managers that need setup.
 */
export function hasPaymentManagers(projectSpec: AgentCoreProjectSpec): boolean {
  return projectSpec.payments.length > 0;
}

/**
 * Clean up a single payment's AWS resources (all connectors, manager, credential providers, IAM roles).
 * Used by both teardown and orphan reconciliation.
 */
async function cleanupSinglePayment(
  region: string,
  name: string,
  state: {
    managerId: string;
    connectors?: Record<string, { connectorId: string; credentialProviderArn: string }>;
    processPaymentRoleArn: string;
    resourceRetrievalRoleArn: string;
    roleCreatedByCli?: boolean;
  }
): Promise<void> {
  const { deletePaymentRoles } = await import('./payment-iam');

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
        console.warn(`Failed to delete connector '${connName}' for payment manager '${name}': ${msg}`);
      }
    }

    // Delete credential provider for this connector (graceful 404)
    const credName = conn.credentialProviderArn.split('/').pop() ?? '';
    if (credName) {
      try {
        await deletePaymentCredentialProvider({ region, name: credName });
      } catch (credErr) {
        const msg = credErr instanceof Error ? credErr.message : String(credErr);
        if (!msg.includes('404') && !msg.includes('NotFound')) {
          console.warn(`Failed to delete credential provider for connector '${connName}': ${msg}`);
        }
      }
    }
  }

  // Delete manager (graceful 404)
  try {
    await deletePaymentManager({ region, paymentManagerId: state.managerId });
  } catch (procErr) {
    const msg = procErr instanceof Error ? procErr.message : String(procErr);
    if (!msg.includes('404') && !msg.includes('NotFound')) {
      console.warn(`Failed to delete manager for payment '${name}': ${msg}`);
    }
  }

  // Delete IAM roles if CLI created them
  if (state.roleCreatedByCli) {
    await deletePaymentRoles({
      region,
      processPaymentRoleArn: state.processPaymentRoleArn,
      resourceRetrievalRoleArn: state.resourceRetrievalRoleArn,
      roleCreatedByCli: true,
    });
  }

  console.info(`Cleaned up payment resources for '${name}'`);
}

/**
 * Clean up imperative payment resources during teardown.
 * Best-effort: logs warnings on failures but does not throw.
 */
export async function cleanupPaymentResources(options: {
  region: string;
  payments: Record<
    string,
    {
      managerId: string;
      connectors?: Record<string, { connectorId: string; credentialProviderArn: string }>;
      processPaymentRoleArn: string;
      resourceRetrievalRoleArn: string;
      roleCreatedByCli?: boolean;
    }
  >;
}): Promise<void> {
  const { region, payments } = options;

  for (const [name, state] of Object.entries(payments)) {
    try {
      await cleanupSinglePayment(region, name, {
        managerId: state.managerId,
        connectors: state.connectors,
        processPaymentRoleArn: state.processPaymentRoleArn,
        resourceRetrievalRoleArn: state.resourceRetrievalRoleArn,
        roleCreatedByCli: state.roleCreatedByCli,
      });
    } catch (err) {
      console.warn(`Failed to clean up payment '${name}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
