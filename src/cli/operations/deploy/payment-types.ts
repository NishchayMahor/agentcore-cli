/**
 * Contract types for pre-deploy payment resource setup.
 *
 * Only credential providers are created imperatively (they hold secrets).
 * PaymentManager, PaymentConnector, and IAM roles are managed by CDK constructs.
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
