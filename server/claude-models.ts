import { execFile } from 'node:child_process';
import { z } from 'zod';
import { claudeModelSchema, type AgentCatalog, type AgentModel } from './agent-models';
import { effortLevels } from './agent-effort';
import type { Config } from './config';
import { agentEnvironment } from './runner';

const entrySchema = z.object({
  value: claudeModelSchema.unwrap(),
  resolvedModel: claudeModelSchema.unwrap().nullish(),
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  supportedEffortLevels: z.array(z.string()).optional(),
});

function versionName(id: string) {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!match) return;
  const [, family, major, minor, context] = match;
  return (
    family[0].toUpperCase() +
    family.slice(1) +
    ' ' +
    major +
    (minor ? '.' + minor : '') +
    (context ? ' · 1M' : '')
  );
}

// Initialization also returns account, command and plugin data. Only project model fields.
function catalogFromOutput(stdout: string): AgentCatalog {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const packet = JSON.parse(line);
    if (
      packet?.type !== 'control_response' ||
      packet.response?.request_id !== 'models' ||
      packet.response.subtype !== 'success'
    )
      continue;
    const entries = z.array(z.unknown()).max(1000).parse(packet.response.response.models);
    const models = new Map<string, AgentModel>();
    let defaultModel: string | undefined;
    for (const entry of entries) {
      const parsed = entrySchema.safeParse(entry);
      if (!parsed.success) continue;
      const { value, resolvedModel, displayName, supportedEffortLevels } = parsed.data;
      if (value === 'default') {
        defaultModel = resolvedModel || undefined;
        continue;
      }
      const version = versionName(resolvedModel || value);
      const model: AgentModel = {
        id: value,
        pinned: !!versionName(value),
        name: version || displayName,
        description: '',
        efforts: effortLevels.claude.filter((level) => supportedEffortLevels?.includes(level)),
        modalities: [],
      };
      models.set(value, model);
      if (resolvedModel && version && !models.has(resolvedModel))
        models.set(resolvedModel, { ...model, id: resolvedModel, name: version, pinned: true });
    }
    if (!models.size && !defaultModel) break;
    return {
      models: [...models.values()],
      defaultModel,
      fetchedAt: new Date().toISOString(),
      stale: false,
      source: 'Catalogo Claude Code. Gli alias seguono gli aggiornamenti della CLI.',
    };
  }
  throw new Error('Claude Code catalog unavailable');
}

export async function claudeModels(config: Config, signal: AbortSignal) {
  signal.throwIfAborted();
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      config.claudeBin,
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--tools',
        '',
        '--setting-sources',
        'user',
        '--settings',
        '{"disableAllHooks":true}',
        '--disable-slash-commands',
      ],
      {
        cwd: config.dataDir,
        env: { ...agentEnvironment(config), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
        maxBuffer: 2_000_000,
        signal,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      },
      (error, output) => (error ? reject(error) : resolve(output)),
    );
    // Send only a control request, never a user prompt. EOF closes the CLI.
    child.stdin!.on('error', reject);
    child.stdin!.end(
      JSON.stringify({
        type: 'control_request',
        request_id: 'models',
        request: { subtype: 'initialize' },
      }) + '\n',
    );
  });
  return catalogFromOutput(stdout);
}
