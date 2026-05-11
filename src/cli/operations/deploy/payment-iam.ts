/**
 * IAM role creation for payment resources.
 *
 * Creates the ProcessPayment role (account-trust) and ResourceRetrieval role
 * (service-trust) needed by payment managers. Also manages the deny-policy
 * on the execution role to prevent agents from calling ProcessPayment directly.
 */
import { getCredentialProvider } from '../../aws';
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';

// ============================================================================
// Types
// ============================================================================

export interface EnsureRoleResult {
  roleArn: string;
  created: boolean;
}

export interface EnsureProcessPaymentRoleOptions {
  region: string;
  projectName: string;
  accountId: string;
}

export interface EnsureResourceRetrievalRoleOptions {
  region: string;
  projectName: string;
  accountId: string;
}

export interface AddPaymentDenyOptions {
  region: string;
  executionRoleArn: string;
  managerArn: string;
}

export interface DeletePaymentRolesOptions {
  region: string;
  processPaymentRoleArn: string;
  resourceRetrievalRoleArn: string;
  roleCreatedByCli: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const PROCESS_PAYMENT_ROLE_SUFFIX = '_PaymentProcessRole';
const RESOURCE_RETRIEVAL_ROLE_SUFFIX = '_PaymentRetrievalRole';
const PAYMENT_DENY_POLICY_NAME = 'AgentCorePaymentDenyProcessPayment';

// ============================================================================
// Helpers
// ============================================================================

function createIamClient(): IAMClient {
  return new IAMClient({
    region: 'us-east-1', // IAM is global, always use us-east-1
    credentials: getCredentialProvider(),
  });
}

function processPaymentRoleName(projectName: string): string {
  return `${projectName}${PROCESS_PAYMENT_ROLE_SUFFIX}`;
}

function resourceRetrievalRoleName(projectName: string): string {
  return `${projectName}${RESOURCE_RETRIEVAL_ROLE_SUFFIX}`;
}

async function roleExists(client: IAMClient, roleName: string): Promise<string | null> {
  try {
    const response = await client.send(new GetRoleCommand({ RoleName: roleName }));
    return response.Role?.Arn ?? null;
  } catch (err) {
    const name = (err as { name?: string }).name ?? '';
    if (name === 'NoSuchEntityException') return null;
    throw err;
  }
}

// ============================================================================
// ProcessPayment Role
// ============================================================================

/**
 * Ensure the ProcessPayment IAM role exists.
 * Trust: account root (arn:aws:iam::{accountId}:root).
 * Permission: bedrock-agentcore:ProcessPayment Allow.
 */
export async function ensureProcessPaymentRole(options: EnsureProcessPaymentRoleOptions): Promise<EnsureRoleResult> {
  const client = createIamClient();
  const roleName = processPaymentRoleName(options.projectName);

  const existingArn = await roleExists(client, roleName);
  if (existingArn) {
    return { roleArn: existingArn, created: false };
  }

  const trustPolicy = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: {
          AWS: `arn:aws:iam::${options.accountId}:root`,
        },
        Action: 'sts:AssumeRole',
      },
    ],
  });

  const createResponse = await client.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: trustPolicy,
      Description: `AgentCore payment ProcessPayment role for project ${options.projectName}`,
      Tags: [
        { Key: 'roleCreatedByCli', Value: 'true' },
        { Key: 'agentcore:project', Value: options.projectName },
      ],
    })
  );

  const roleArn = createResponse.Role?.Arn;
  if (!roleArn) {
    throw new Error(`Failed to create ProcessPayment role "${roleName}": no ARN returned`);
  }

  // Attach inline policy for ProcessPayment permission
  await client.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: 'AllowProcessPayment',
      PolicyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: 'bedrock-agentcore:ProcessPayment',
            Resource: '*',
          },
        ],
      }),
    })
  );

  return { roleArn, created: true };
}

// ============================================================================
// ResourceRetrieval Role
// ============================================================================

/**
 * Ensure the ResourceRetrieval IAM role exists.
 * Trust: bedrock-agentcore.amazonaws.com AND preprod.genesis-service.aws.internal.
 * Permissions: token-vault, workload-identity, secretsmanager read, sts:SetContext.
 */
export async function ensureResourceRetrievalRole(
  options: EnsureResourceRetrievalRoleOptions
): Promise<EnsureRoleResult> {
  const client = createIamClient();
  const roleName = resourceRetrievalRoleName(options.projectName);

  const existingArn = await roleExists(client, roleName);
  if (existingArn) {
    return { roleArn: existingArn, created: false };
  }

  const trustPolicy = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: {
          Service: [
            'bedrock-agentcore.amazonaws.com',
            'preprod.genesis-service.aws.internal',
            'developer.genesis-service.aws.internal',
          ],
        },
        Action: 'sts:AssumeRole',
      },
    ],
  });

  const createResponse = await client.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: trustPolicy,
      Description: `AgentCore payment ResourceRetrieval role for project ${options.projectName}`,
      Tags: [
        { Key: 'roleCreatedByCli', Value: 'true' },
        { Key: 'agentcore:project', Value: options.projectName },
      ],
    })
  );

  const roleArn = createResponse.Role?.Arn;
  if (!roleArn) {
    throw new Error(`Failed to create ResourceRetrieval role "${roleName}": no ARN returned`);
  }

  // Attach inline policy for token-vault, workload-identity, secretsmanager, sts:SetContext
  await client.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: 'AllowResourceRetrieval',
      PolicyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'BedrockAgentCoreResourceRetrieval',
            Effect: 'Allow',
            Action: 'bedrock-agentcore:*',
            Resource: [
              `arn:aws:bedrock-agentcore:*:${options.accountId}:token-vault/default`,
              `arn:aws:bedrock-agentcore:*:${options.accountId}:token-vault/default/*`,
              `arn:aws:bedrock-agentcore:*:${options.accountId}:token-vault/default/paymentcredentialprovider/*`,
              `arn:aws:bedrock-agentcore:*:${options.accountId}:workload-identity-directory/default`,
              `arn:aws:bedrock-agentcore:*:${options.accountId}:workload-identity-directory/default/workload-identity/*`,
            ],
          },
          {
            Sid: 'SecretsManagerAccess',
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: `arn:aws:secretsmanager:*:${options.accountId}:secret:*`,
          },
          {
            Sid: 'StsSetContext',
            Effect: 'Allow',
            Action: 'sts:SetContext',
            Resource: `arn:aws:sts::${options.accountId}:self`,
          },
        ],
      }),
    })
  );

  return { roleArn, created: true };
}

// ============================================================================
// Execution Role Payment Deny Policy
// ============================================================================

/**
 * Add inline policy to the execution role that allows instrument/session CRUD
 * but explicitly denies ProcessPayment. This runs AFTER CDK deploy.
 */
export async function addPaymentDenyToExecutionRole(options: AddPaymentDenyOptions): Promise<void> {
  const client = createIamClient();

  // Extract role name from ARN (arn:aws:iam::123456789012:role/RoleName)
  const roleArn = options.executionRoleArn;
  const roleName = roleArn.split('/').pop();
  if (!roleName) {
    throw new Error(`Cannot extract role name from ARN: ${roleArn}`);
  }

  await client.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: PAYMENT_DENY_POLICY_NAME,
      PolicyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowPaymentManagement',
            Effect: 'Allow',
            Action: [
              'bedrock-agentcore:CreatePaymentInstrument',
              'bedrock-agentcore:GetPaymentInstrument',
              'bedrock-agentcore:ListPaymentInstruments',
              'bedrock-agentcore:DeletePaymentInstrument',
              'bedrock-agentcore:CreatePaymentSession',
              'bedrock-agentcore:GetPaymentSession',
              'bedrock-agentcore:ListPaymentSessions',
              'bedrock-agentcore:DeletePaymentSession',
            ],
            Resource: '*',
          },
          {
            Sid: 'DenyProcessPayment',
            Effect: 'Deny',
            Action: 'bedrock-agentcore:ProcessPayment',
            Resource: '*',
          },
        ],
      }),
    })
  );
}

// ============================================================================
// Cleanup
// ============================================================================

/**
 * Delete payment IAM roles. Only deletes roles that were created by the CLI.
 */
export async function deletePaymentRoles(options: DeletePaymentRolesOptions): Promise<void> {
  if (!options.roleCreatedByCli) return;

  const client = createIamClient();

  const roleArns = [options.processPaymentRoleArn, options.resourceRetrievalRoleArn];
  for (const roleArn of roleArns) {
    if (!roleArn) continue;

    const roleName = roleArn.split('/').pop();
    if (!roleName) continue;

    try {
      // Remove inline policies
      const inlinePolicies = await client.send(new ListRolePoliciesCommand({ RoleName: roleName }));
      for (const policyName of inlinePolicies.PolicyNames ?? []) {
        await client.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }));
      }

      // Detach managed policies
      const attachedPolicies = await client.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName }));
      for (const policy of attachedPolicies.AttachedPolicies ?? []) {
        if (policy.PolicyArn) {
          await client.send(new DetachRolePolicyCommand({ RoleName: roleName, PolicyArn: policy.PolicyArn }));
        }
      }

      // Delete the role
      await client.send(new DeleteRoleCommand({ RoleName: roleName }));
    } catch (err) {
      const name = (err as { name?: string }).name ?? '';
      if (name === 'NoSuchEntityException') continue;
      throw new Error(
        `Failed to delete payment role "${roleName}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
