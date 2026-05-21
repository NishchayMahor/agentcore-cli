import { COMMAND_DESCRIPTIONS } from '../../tui/copy';
import { handleValidate } from './action';
import type { Command } from '@commander-js/extra-typings';
import { Text, render } from 'ink';

export const registerValidate = (program: Command) => {
  program
    .command('validate')
    .option('-d, --directory <path>', 'Project directory containing agentcore config')
    .option('--json', 'Output as JSON [non-interactive]')
    .description(COMMAND_DESCRIPTIONS.validate)
    .action(async options => {
      const result = await handleValidate(options);

      if (options.json) {
        if (result.success) {
          console.log(JSON.stringify({ success: true }));
        } else {
          // codeql[js/clear-text-logging]: result.error.message contains validation messages
          // and env-var NAMES (e.g. "AGENTCORE_CREDENTIAL_FOO_API_KEY_SECRET" — the variable
          // name, not its value). It never contains credential values; the validate flow only
          // checks .env.local presence and references vars by name.
          console.log(JSON.stringify({ success: false, error: result.error.message }));
        }
        process.exit(result.success ? 0 : 1);
      } else if (result.success) {
        render(<Text color="green">Valid</Text>);
        process.exit(0);
      } else {
        render(<Text color="red">{result.error.message}</Text>);
        process.exit(1);
      }
    });
};
