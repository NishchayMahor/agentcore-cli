/**
 * IAM role creation for payment resources.
 *
 * Creates the ProcessPayment role (account-trust) and ResourceRetrieval role
 * (service-trust) needed by payment managers. Also manages the deny-policy
 * on the execution role to prevent agents from calling ProcessPayment directly.
 */
import { getCredentialProvider } from '../../aws';
import { arnPrefix, dnsSuffix } from '../../aws/partition';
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
const IAM_ROLE_NAME_MAX_LENGTH = 64;

// ============================================================================
// Helpers
// ============================================================================

function createIamClient(): IAMClient {
  return new IAMClient({
    region: 'us-east-1',
    credentials: getCredentialProvider(),
  });
}

function processPaymentRoleName(projectName: string): string {
  const maxBase = IAM_ROLE_NAME_MAX_LENGTH - PROCESS_PAYMENT_ROLE_SUFFIX.length;
  return `${projectName.slice(0, maxBase)}${PROCESS_PAYMENT_ROLE_SUFFIX}`;
}

function resourceRetrievalRoleName(projectName: string): string {
  const maxBase = IAM_ROLE_NAME_MAX_LENGTH - RESOURCE_RETRIEVAL_ROLE_SUFFIX.length;
  return `${projectName.slice(0, maxBase)}${RESOURCE_RETRIEVAL_ROLE_SUFFIX}`;
}

function extractRoleName(roleArn: string): string | null {
  const match = /:role\/(.+)$/.exec(roleArn);
  return match?.[1] ?? null;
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
 * Trust: account root.
 * Permission: bedrock-agentcore:ProcessPayment Allow.
 */
export async function ensureProcessPaymentRole(options: EnsureProcessPaymentRoleOptions): Promise<EnsureRoleResult> {
  const client = createIamClient();
  const roleName = processPaymentRoleName(options.projectName);

  const existingArn = await roleExists(client, roleName);
  if (existingArn) {
    return { roleArn: existingArn, created: false };
  }

  const arn = arnPrefix(options.region);
  const trustPolicy = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: {
          AWS: `${arn}:iam::${options.accountId}:root`,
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
 * Permissions: token retrieval, workload identity, secretsmanager read, sts:SetContext.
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
            `bedrock-agentcore.${dnsSuffix(options.region)}`,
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

  const arn = arnPrefix(options.region);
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
            Action: [
              'bedrock-agentcore:RetrieveToken',
              'bedrock-agentcore:GetWorkloadIdentity',
              'bedrock-agentcore:GetPaymentCredentialProvider',
            ],
            Resource: [
              `${arn}:bedrock-agentcore:*:${options.accountId}:token-vault/default`,
              `${arn}:bedrock-agentcore:*:${options.accountId}:token-vault/default/*`,
              `${arn}:bedrock-agentcore:*:${options.accountId}:token-vault/default/paymentcredentialprovider/*`,
              `${arn}:bedrock-agentcore:*:${options.accountId}:workload-identity-directory/default`,
              `${arn}:bedrock-agentcore:*:${options.accountId}:workload-identity-directory/default/workload-identity/*`,
            ],
          },
          {
            Sid: 'SecretsManagerAccess',
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: `${arn}:secretsmanager:*:${options.accountId}:secret:*`,
          },
          {
            Sid: 'StsSetContext',
            Effect: 'Allow',
            Action: 'sts:SetContext',
            Resource: `${arn}:sts::${options.accountId}:self`,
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

  const roleName = extractRoleName(options.executionRoleArn);
  if (!roleName) {
    throw new Error(`Cannot extract role name from ARN: ${options.executionRoleArn}`);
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

    const roleName = extractRoleName(roleArn);
    if (!roleName) continue;

    try {
      const inlinePolicies = await client.send(new ListRolePoliciesCommand({ RoleName: roleName }));
      for (const policyName of inlinePolicies.PolicyNames ?? []) {
        await client.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }));
      }

      const attachedPolicies = await client.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName }));
      for (const policy of attachedPolicies.AttachedPolicies ?? []) {
        if (policy.PolicyArn) {
          await client.send(new DetachRolePolicyCommand({ RoleName: roleName, PolicyArn: policy.PolicyArn }));
        }
      }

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
