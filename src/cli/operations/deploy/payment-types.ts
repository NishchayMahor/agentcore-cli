/**
 * Contract types for pre-deploy payment resource setup.
 *
 * PaymentDeployResult captures the outcome of creating credential providers,
 * IAM roles, payment managers, and connectors before CDK synth runs.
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

export interface PaymentDeployResult {
  managers: Record<string, PaymentManagerResult>;
  hasErrors: boolean;
  errors: string[];
}
