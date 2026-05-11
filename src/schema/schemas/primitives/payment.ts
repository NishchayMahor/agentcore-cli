import { z } from 'zod';

// ============================================================================
// Payment Provider Schema
// ============================================================================

export const PaymentProviderSchema = z.enum(['CoinbaseCDP', 'StripePrivy']);
export type PaymentProvider = z.infer<typeof PaymentProviderSchema>;

// ============================================================================
// Payment Pattern Schema
// ============================================================================

export const PaymentPatternSchema = z.enum(['interceptor', 'tool-based']);
export type PaymentPattern = z.infer<typeof PaymentPatternSchema>;

// ============================================================================
// Payment Manager Name Schema
// ============================================================================

export const PaymentManagerNameSchema = z
  .string()
  .min(1, 'Payment manager name is required')
  .max(48)
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/,
    'Must begin with a letter and contain only alphanumeric characters and underscores (max 48 chars)'
  );

// ============================================================================
// Payment Connector Name Schema
// ============================================================================

export const PaymentConnectorNameSchema = z
  .string()
  .min(1, 'Payment connector name is required')
  .max(48)
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/,
    'Must begin with a letter and contain only alphanumeric characters and underscores (max 48 chars)'
  );

// ============================================================================
// Payment Connector Schema
// ============================================================================

export const PaymentConnectorSchema = z.object({
  name: PaymentConnectorNameSchema,
  provider: PaymentProviderSchema.default('CoinbaseCDP'),
  credentialName: z.string().min(1),
});

export type PaymentConnector = z.infer<typeof PaymentConnectorSchema>;

// ============================================================================
// Payment Manager Schema
// ============================================================================

export const PaymentManagerSchema = z
  .object({
    name: PaymentManagerNameSchema,
    authorizerType: z.enum(['AWS_IAM', 'CUSTOM_JWT']).default('AWS_IAM'),
    authorizerConfiguration: z
      .object({
        customJWTAuthorizer: z.object({
          discoveryUrl: z.string().url(),
          allowedClients: z.array(z.string()).optional(),
          allowedAudience: z.array(z.string()).optional(),
          allowedScopes: z.array(z.string()).optional(),
        }),
      })
      .optional(),
    pattern: PaymentPatternSchema.default('interceptor'),
    connectors: z.array(PaymentConnectorSchema).default([]),
    description: z.string().optional(),
    autoPayment: z.boolean().default(true).optional(),
    defaultSpendLimit: z.string().optional(),
    paymentToolAllowlist: z.array(z.string()).optional(),
    networkPreferences: z.array(z.string()).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.authorizerType === 'CUSTOM_JWT' && !data.authorizerConfiguration?.customJWTAuthorizer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'authorizerConfiguration with customJWTAuthorizer is required when authorizerType is CUSTOM_JWT',
        path: ['authorizerConfiguration'],
      });
    }
  });

export type PaymentManager = z.infer<typeof PaymentManagerSchema>;

// ============================================================================
// Payment Authorizer Type Schema (for CLI parsing)
// ============================================================================

export const PaymentAuthorizerTypeSchema = z.enum(['AWS_IAM', 'CUSTOM_JWT']);
export type PaymentAuthorizerType = z.infer<typeof PaymentAuthorizerTypeSchema>;
