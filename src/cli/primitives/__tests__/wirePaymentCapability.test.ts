import type { AgentCoreProjectSpec } from '../../../schema';
import { PaymentManagerPrimitive } from '../PaymentManagerPrimitive';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks — must be defined before any imports are processed
// ---------------------------------------------------------------------------
const {
  mockFindConfigRoot,
  mockReadProjectSpec,
  mockWriteProjectSpec,
  mockExistsSync,
  mockMkdirSync,
  mockCopyFileSync,
  mockWriteFileSync,
  mockReadFileSync,
} = vi.hoisted(() => ({
  mockFindConfigRoot: vi.fn().mockReturnValue('/project/agentcore'),
  mockReadProjectSpec: vi.fn(),
  mockWriteProjectSpec: vi.fn().mockResolvedValue(undefined),
  mockExistsSync: vi.fn(),
  mockMkdirSync: vi.fn(),
  mockCopyFileSync: vi.fn(),
  mockWriteFileSync: vi.fn(),
  mockReadFileSync: vi.fn(),
}));

vi.mock('../../../lib', () => {
  const MockConfigIO = vi.fn(function (this: Record<string, unknown>) {
    this.configExists = vi.fn().mockReturnValue(true);
    this.readProjectSpec = mockReadProjectSpec;
    this.writeProjectSpec = mockWriteProjectSpec;
  });
  return {
    ConfigIO: MockConfigIO,
    findConfigRoot: mockFindConfigRoot,
    setEnvVar: vi.fn().mockResolvedValue(undefined),
    removeEnvVars: vi.fn().mockResolvedValue(undefined),
    toError: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
    serializeResult: (r: unknown) => r,
    ResourceNotFoundError: class extends Error {
      constructor(m: string) {
        super(m);
        this.name = 'ResourceNotFoundError';
      }
    },
  };
});

vi.mock('node:fs', () => ({
  existsSync: mockExistsSync,
  mkdirSync: mockMkdirSync,
  copyFileSync: mockCopyFileSync,
  writeFileSync: mockWriteFileSync,
  readFileSync: mockReadFileSync,
}));

vi.mock('../../templates/templateRoot', () => ({
  getTemplatePath: (...segments: string[]) => `/cli-templates/${segments.join('/')}`,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal valid AgentCoreProjectSpec with one runtime at the given codeLocation */
function makeProject(codeLocation: string): AgentCoreProjectSpec {
  return {
    name: 'test-project',
    version: 1,
    managedBy: 'CDK' as const,
    runtimes: [
      {
        name: 'my-agent',
        build: 'CodeZip' as const,
        entrypoint: 'main.handler' as any,
        codeLocation: codeLocation as any,
      },
    ],
    memories: [],
    credentials: [],
    evaluators: [],
    onlineEvalConfigs: [],
    agentCoreGateways: [],
    policyEngines: [],
    configBundles: [],
    abTests: [],
    httpGateways: [],
    payments: [],
  };
}

/** Absolute agent directory derived from project root + codeLocation */
const PROJECT_ROOT = '/project';
const CODE_LOCATION = 'agents/my-agent';
const AGENT_DIR = `${PROJECT_ROOT}/${CODE_LOCATION}`;
const CAP_DIR = `${AGENT_DIR}/capabilities/payments`;
const PAYMENTS_PY_DEST = `${CAP_DIR}/payments.py`;
const PAYMENTS_PY_SRC = `/cli-templates/python/http/strands/capabilities/payments/payments.py`;
const TEMPLATE_DIR = `/cli-templates/python/http/strands/capabilities/payments`;
const MAIN_PY = `${AGENT_DIR}/main.py`;
const CAP_INIT = `${CAP_DIR}/__init__.py`;
const PARENT_INIT = `${AGENT_DIR}/capabilities/__init__.py`;

/** Default add options that skip duplicate/CUSTOM_JWT guards */
const ADD_OPTIONS = {
  name: 'payments-mgr',
  authorizerType: 'AWS_IAM' as const,
  pattern: 'interceptor' as const,
};

/** Call primitive.add() which internally calls wirePaymentCapability() for every runtime */
async function callAdd(primitive: PaymentManagerPrimitive, project: AgentCoreProjectSpec) {
  mockReadProjectSpec.mockResolvedValue(project);
  return primitive.add(ADD_OPTIONS);
}

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------
describe('wirePaymentCapability (via PaymentManagerPrimitive.add)', () => {
  let primitive: PaymentManagerPrimitive;

  beforeEach(() => {
    vi.clearAllMocks();
    primitive = new PaymentManagerPrimitive();

    // Default: template directory exists, cap dir does NOT yet exist (so we proceed)
    mockExistsSync.mockImplementation((p: string) => {
      if (p === TEMPLATE_DIR) return true;
      if (p === PAYMENTS_PY_DEST) return false; // not yet copied — trigger wiring
      return false; // everything else absent by default
    });

    // readFileSync returns a minimal main.py by default (overridden per test)
    mockReadFileSync.mockReturnValue('');
  });

  // =========================================================================
  // Test 1 – Template agent: get_or_create_agent() pattern
  // =========================================================================
  describe('template agent with get_or_create_agent() pattern', () => {
    const templateMain = [
      'import os',
      'from strands import Agent, tool',
      '',
      '_agent = None',
      '',
      'def get_or_create_agent():',
      '    global _agent',
      '    if _agent is None:',
      '        _agent = Agent(',
      '            model=load_model(),',
      '            system_prompt="You are helpful.",',
      '            tools=tools,',
      '        )',
      '    return _agent',
      '',
      '@app.entrypoint',
      'async def invoke(payload, context):',
      '    agent = get_or_create_agent()',
      '    stream = agent.stream_async(payload.get("prompt"))',
      '    async for event in stream:',
      '        yield event',
    ].join('\n');

    beforeEach(() => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(templateMain);
    });

    it('replaces "agent = get_or_create_agent()" with per-invocation plugin block', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      expect(mockWriteFileSync).toHaveBeenCalledWith(MAIN_PY, expect.any(String));
      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      // Original call is gone
      expect(written).not.toContain('agent = get_or_create_agent()');

      // Per-invocation plugin block inserted
      expect(written).toContain('user_id = payload.get("user_id")');
      expect(written).toContain('instrument_id = payload.get("payment_instrument_id")');
      expect(written).toContain('session_id = payload.get("payment_session_id")');
      expect(written).toContain('payments_plugin = create_payments_plugin(user_id, instrument_id, session_id)');
      expect(written).toContain('plugins = [payments_plugin] if payments_plugin else []');

      // Replacement spawns a new Agent() constructor
      expect(written).toContain('agent = Agent(');
      expect(written).toContain('plugins=plugins,');

      // Import line inserted
      expect(written).toContain('from capabilities.payments.payments import create_payments_plugin');
    });

    it('inserts the import after the last existing import line', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      // 'from strands import Agent, tool' is the last import; new import comes after it
      const strandsPos = written.indexOf('from strands import Agent, tool');
      const pluginImportPos = written.indexOf('from capabilities.payments.payments import create_payments_plugin');
      expect(strandsPos).toBeGreaterThanOrEqual(0);
      expect(pluginImportPos).toBeGreaterThan(strandsPos);
    });
  });

  // =========================================================================
  // Test 2 – BYO agent: Agent() constructor present but no get_or_create_agent
  // =========================================================================
  describe('BYO agent with existing Agent() constructor', () => {
    const byoMain = [
      'import os',
      'from strands import Agent, tool',
      '',
      '@app.entrypoint',
      'async def invoke(payload, context):',
      '    agent = Agent(',
      '        model="anthropic.claude-3-5-sonnet-20241022-v2:0",',
      '        system_prompt="You are a payment assistant.",',
      '        tools=my_tools,',
      '    )',
      '    stream = agent.stream_async(payload.get("prompt"))',
      '    async for event in stream:',
      '        yield event',
    ].join('\n');

    beforeEach(() => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(byoMain);
    });

    it('inserts plugin setup block before the existing Agent() constructor', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      // Plugin setup block is present
      expect(written).toContain('user_id = payload.get("user_id")');
      expect(written).toContain('payments_plugin = create_payments_plugin(user_id, instrument_id, session_id)');
      expect(written).toContain('plugins = [payments_plugin] if payments_plugin else []');

      // Plugin setup appears before Agent(
      const pluginPos = written.indexOf('payments_plugin = create_payments_plugin');
      const agentPos = written.indexOf('agent = Agent(');
      expect(pluginPos).toBeGreaterThanOrEqual(0);
      expect(agentPos).toBeGreaterThan(pluginPos);
    });

    it('adds TODO comment to add plugins= to existing Agent() constructor', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      expect(written).toContain('# TODO: Add plugins=plugins to your Agent() constructor below');
    });

    it('inserts the payment import line', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      expect(written).toContain('from capabilities.payments.payments import create_payments_plugin');
    });
  });

  // =========================================================================
  // Test 3 – Minimal agent: no known pattern
  // =========================================================================
  describe('minimal agent with neither get_or_create_agent nor Agent() pattern', () => {
    const minimalMain = ['def h(e, c): pass'].join('\n');

    beforeEach(() => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(minimalMain);
    });

    it('adds the import line at the top when there are no existing imports', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      expect(written).toContain('from capabilities.payments.payments import create_payments_plugin');
    });

    it('does NOT insert a plugin block when no known agent pattern found', async () => {
      const result = await callAdd(primitive, makeProject(CODE_LOCATION));
      expect(result.success).toBe(true);

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      // No plugin setup injected
      expect(written).not.toContain('payments_plugin = create_payments_plugin');
      expect(written).not.toContain('plugins = [payments_plugin]');
    });
  });

  // =========================================================================
  // Test 4 – Idempotency: running twice doesn't double-add imports
  // =========================================================================
  describe('idempotency', () => {
    it('does not re-process main.py when payments.py already exists in cap dir', async () => {
      // Simulate already-wired state: payments.py already present
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return true; // already wired
        return false;
      });
      mockReadFileSync.mockReturnValue(
        'from capabilities.payments.payments import create_payments_plugin\ndef h(e,c): pass'
      );

      // First add
      const project = makeProject(CODE_LOCATION);
      await callAdd(primitive, project);

      // Second add (simulate calling add again with updated project that now has the payment manager)
      const _projectWithManager: AgentCoreProjectSpec = {
        ...project,
        payments: [
          {
            name: ADD_OPTIONS.name,
            authorizerType: ADD_OPTIONS.authorizerType,
            pattern: ADD_OPTIONS.pattern,
            connectors: [],
          },
        ],
      };
      // Reset the mock to allow the second write to the project spec
      mockWriteProjectSpec.mockResolvedValue(undefined);
      // But now payments already exist, so checkDuplicate will reject it
      // Instead test that writeFileSync on main.py is never called when payments.py already exists
      vi.clearAllMocks();
      mockWriteProjectSpec.mockResolvedValue(undefined);
      mockFindConfigRoot.mockReturnValue('/project/agentcore');
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return true; // already present
        return false;
      });
      mockReadProjectSpec.mockResolvedValue({ ...project, payments: [] });

      await primitive.add(ADD_OPTIONS);

      // wirePaymentCapability exits early (payments.py already exists), so main.py never written
      const mainPyWrite = mockWriteFileSync.mock.calls.find((c: unknown[]) => (c[0] as string) === MAIN_PY);
      expect(mainPyWrite).toBeUndefined();
    });

    it('does not double-add import if create_payments_plugin already in main.py', async () => {
      const alreadyPatched = [
        'from strands import Agent',
        'from capabilities.payments.payments import create_payments_plugin',
        '',
        '@app.entrypoint',
        'async def invoke(payload, context):',
        '    payments_plugin = create_payments_plugin("u", None, None)',
        '    pass',
      ].join('\n');

      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false; // cap dir missing — enter wiring
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(alreadyPatched);

      await callAdd(primitive, makeProject(CODE_LOCATION));

      // main.py must NOT be written because create_payments_plugin already present
      const mainPyWrite = mockWriteFileSync.mock.calls.find((c: unknown[]) => (c[0] as string) === MAIN_PY);
      expect(mainPyWrite).toBeUndefined();
    });
  });

  // =========================================================================
  // Test 5 – capabilities/payments/ directory created and payments.py copied
  // =========================================================================
  describe('capabilities/payments/ directory and payments.py', () => {
    beforeEach(() => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return false; // no main.py → skip patching
        return false;
      });
      mockReadFileSync.mockReturnValue('');
    });

    it('creates capabilities/payments/ directory with recursive flag', async () => {
      await callAdd(primitive, makeProject(CODE_LOCATION));

      expect(mockMkdirSync).toHaveBeenCalledWith(CAP_DIR, { recursive: true });
    });

    it('copies payments.py from template to capabilities/payments/', async () => {
      await callAdd(primitive, makeProject(CODE_LOCATION));

      expect(mockCopyFileSync).toHaveBeenCalledWith(PAYMENTS_PY_SRC, PAYMENTS_PY_DEST);
    });

    it('skips wiring entirely when template directory does not exist', async () => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === TEMPLATE_DIR) return false; // template missing
        return false;
      });

      await callAdd(primitive, makeProject(CODE_LOCATION));

      expect(mockMkdirSync).not.toHaveBeenCalled();
      expect(mockCopyFileSync).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Test 6 – capabilities/__init__.py created if missing
  // =========================================================================
  describe('__init__.py creation', () => {
    beforeEach(() => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return false;
        return false; // init files absent
      });
    });

    it('creates capabilities/payments/__init__.py when absent', async () => {
      await callAdd(primitive, makeProject(CODE_LOCATION));

      expect(mockWriteFileSync).toHaveBeenCalledWith(CAP_INIT, '');
    });

    it('creates capabilities/__init__.py when absent', async () => {
      await callAdd(primitive, makeProject(CODE_LOCATION));

      expect(mockWriteFileSync).toHaveBeenCalledWith(PARENT_INIT, '');
    });

    it('does not overwrite capabilities/payments/__init__.py when it already exists', async () => {
      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return false;
        if (p === CAP_INIT) return true; // already exists
        if (p === PARENT_INIT) return true; // already exists
        return false;
      });

      await callAdd(primitive, makeProject(CODE_LOCATION));

      const initWrites = mockWriteFileSync.mock.calls.filter(
        (c: unknown[]) => (c[0] as string) === CAP_INIT || (c[0] as string) === PARENT_INIT
      );
      expect(initWrites).toHaveLength(0);
    });
  });

  // =========================================================================
  // Test 7 – Import line inserted at the correct position
  // =========================================================================
  describe('import line position', () => {
    it('inserts after the last import when multiple imports exist', async () => {
      const main = [
        'import os',
        'import logging',
        'from strands import Agent, tool',
        'from bedrock_agentcore.runtime import BedrockAgentCoreApp',
        '',
        'app = BedrockAgentCoreApp()',
        '',
        '@app.entrypoint',
        'async def invoke(payload, context):',
        '    pass',
      ].join('\n');

      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(main);

      await callAdd(primitive, makeProject(CODE_LOCATION));

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      const lastOriginalImport = 'from bedrock_agentcore.runtime import BedrockAgentCoreApp';
      const pluginImport = 'from capabilities.payments.payments import create_payments_plugin';

      const lastImportPos = written.indexOf(lastOriginalImport);
      const pluginImportPos = written.indexOf(pluginImport);

      // Import lands immediately after the last existing import
      expect(pluginImportPos).toBeGreaterThan(lastImportPos);
      // Nothing but a newline separates them
      const between = written.slice(lastImportPos + lastOriginalImport.length, pluginImportPos);
      expect(between).toBe('\n');
    });

    it('prepends import at top of file when there are no existing imports', async () => {
      const noImports = ['def handler(event, context):', '    return {}'].join('\n');

      mockExistsSync.mockImplementation((p: string) => {
        if (p === TEMPLATE_DIR) return true;
        if (p === PAYMENTS_PY_DEST) return false;
        if (p === MAIN_PY) return true;
        return false;
      });
      mockReadFileSync.mockReturnValue(noImports);

      await callAdd(primitive, makeProject(CODE_LOCATION));

      const written: string = mockWriteFileSync.mock.calls.find(
        (c: unknown[]) => (c[0] as string) === MAIN_PY
      )![1] as string;

      expect(written.startsWith('from capabilities.payments.payments import create_payments_plugin')).toBe(true);
    });
  });
});
