/**
 * Contract types for pre-deploy payment resource setup.
 *
 * PaymentPreDeployResult captures the outcome of creating credential providers
 * before CDK synth runs. PaymentManager, PaymentConnector, and IAM roles are
 * now managed by CDK constructs (not pre-deploy).
 */

export interface PaymentCredentialProviderResult {
  credentialProviderArn: string;
  credentialProviderName: string;
}

export interface PaymentPreDeployResult {
  credentialProviders: Record<string, PaymentCredentialProviderResult>;
  hasErrors: boolean;
  errors: string[];
}

/**
 * Legacy type: still used for reading old deployed-state entries during migration
 * and for backward-compatible teardown.
 */
export interface PaymentConnectorResult {
  connectorId: string;
  credentialProviderArn: string;
  credentialProviderName?: string;
}

export interface PaymentManagerResult {
  managerId: string;
  managerArn: string;
  connectors: Record<string, PaymentConnectorResult>;
  processPaymentRoleArn: string;
  resourceRetrievalRoleArn: string;
  roleCreatedByCli: boolean;
  autoPayment?: boolean;
  paymentToolAllowlist?: string[];
  networkPreferences?: string[];
}

/**
 * @deprecated Use PaymentPreDeployResult for new code. This is kept for
 * backward compat when reading old deployed-state during migration.
 */
export interface PaymentDeployResult {
  managers: Record<string, PaymentManagerResult>;
  hasErrors: boolean;
  errors: string[];
}
