import {
  AgentCoreApplication,
  AgentCoreMcp,
  type AgentCoreProjectSpec,
  type AgentCoreMcpSpec,
} from '@aws/agentcore-cdk';
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';

export interface AgentCoreStackProps extends StackProps {
  /**
   * The AgentCore project specification containing agents, memories, and credentials.
   */
  spec: AgentCoreProjectSpec;
  /**
   * The MCP specification containing gateways and servers.
   */
  mcpSpec?: AgentCoreMcpSpec;
  /**
   * Credential provider ARNs from deployed state, keyed by credential name.
   */
  credentials?: Record<string, { credentialProviderArn: string; clientSecretArn?: string }>;
  /**
   * Payment manager state from deployed state, keyed by payment name.
   */
  paymentState?: Record<
    string,
    {
      managerArn: string;
      processPaymentRoleArn: string;
      connectors: Record<string, { connectorId: string; credentialProviderArn: string; credentialProviderName?: string }>;
      autoPayment?: boolean;
      paymentToolAllowlist?: string[];
      networkPreferences?: string[];
    }
  >;
}

/**
 * CDK Stack that deploys AgentCore infrastructure.
 *
 * This is a thin wrapper that instantiates L3 constructs.
 * All resource logic and outputs are contained within the L3 constructs.
 */
export class AgentCoreStack extends Stack {
  /** The AgentCore application containing all agent environments */
  public readonly application: AgentCoreApplication;

  constructor(scope: Construct, id: string, props: AgentCoreStackProps) {
    super(scope, id, props);

    const { spec, mcpSpec, credentials, paymentState } = props;

    // Create AgentCoreApplication with all agents
    this.application = new AgentCoreApplication(this, 'Application', {
      spec,
    });

    // Create AgentCoreMcp if there are gateways configured
    if (mcpSpec?.agentCoreGateways && mcpSpec.agentCoreGateways.length > 0) {
      new AgentCoreMcp(this, 'Mcp', {
        projectName: spec.name,
        mcpSpec,
        agentCoreApplication: this.application,
        credentials,
        projectTags: spec.tags,
      });
    }

    // Wire payment manager env vars into agent environments
    if (paymentState) {
      for (const [name, state] of Object.entries(paymentState)) {
        const prefix = `AGENTCORE_PAYMENT_${name.toUpperCase().replace(/-/g, '_')}`;
        for (const env of this.application.environments.values()) {
          env.runtime.addEnvironmentVariable(`${prefix}_MANAGER_ARN`, state.managerArn);
          env.runtime.addEnvironmentVariable(`${prefix}_PROCESS_PAYMENT_ROLE_ARN`, state.processPaymentRoleArn);
          const firstConnector = Object.values(state.connectors ?? {})[0];
          if (firstConnector) {
            env.runtime.addEnvironmentVariable(`${prefix}_CONNECTOR_ID`, firstConnector.connectorId);
            if (firstConnector.credentialProviderName) {
              env.runtime.addEnvironmentVariable(`${prefix}_CREDENTIAL_PROVIDER_NAME`, firstConnector.credentialProviderName);
            }
          }
          if (state.autoPayment !== undefined) {
            env.runtime.addEnvironmentVariable(`${prefix}_AUTO_PAYMENT`, String(state.autoPayment));
          }
          if (state.paymentToolAllowlist) {
            env.runtime.addEnvironmentVariable(`${prefix}_TOOL_ALLOWLIST`, state.paymentToolAllowlist.join(','));
          }
          if (state.networkPreferences) {
            env.runtime.addEnvironmentVariable(`${prefix}_NETWORK_PREFERENCES`, state.networkPreferences.join(','));
          }
        }
      }

    }

    // Stack-level output
    new CfnOutput(this, 'StackNameOutput', {
      description: 'Name of the CloudFormation Stack',
      value: this.stackName,
    });
  }
}
