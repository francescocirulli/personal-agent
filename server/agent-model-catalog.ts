import { z } from 'zod';
import type { Config } from './config';
import type { Agent } from './store';
import { agentModels, modelSchema, type AgentCatalog, type AgentModel } from './agent-models';
import { effortLevels, type Effort } from './agent-effort';
import { agentEnvironment } from './runner';
import { claudeModels } from './claude-models';
import { codexRpc } from './codex-rpc';

const pageSchema = z.object({
  data: z
    .array(
      z.object({
        model: z.string(),
        displayName: z.string(),
        description: z.string().optional(),
        hidden: z.boolean().optional(),
        supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })).optional(),
        defaultReasoningEffort: z.string().optional(),
        inputModalities: z.array(z.string()).optional(),
      }),
    )
    .max(1000),
  nextCursor: z.string().max(4096).nullable().optional(),
});

// Read the CLI's picker catalog without starting a thread or a model turn.
export class AgentModelCatalog {
  private controller = new AbortController();
  private pending = new Map<Agent, Promise<AgentCatalog>>();
  private cache = new Map<Agent, { catalog: AgentCatalog; expiresAt: number }>();
  constructor(private config: Config) {}

  read(agent: Agent, refresh = false): Promise<AgentCatalog> {
    this.controller.signal.throwIfAborted();
    if (this.config.demo) return agentModels(agent, true);
    const pending = this.pending.get(agent);
    if (pending) return pending;
    const cached = this.cache.get(agent);
    if (!refresh && cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.catalog);
    const request = this.probe(agent)
      .then((catalog) => {
        this.cache.set(agent, {
          catalog,
          expiresAt: Date.now() + (catalog.stale ? 15000 : 300000),
        });
        return catalog;
      })
      .finally(() => this.pending.delete(agent));
    this.pending.set(agent, request);
    return request;
  }

  private async probe(agent: Agent): Promise<AgentCatalog> {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10000)]);
    try {
      return await (agent === 'claude' ? claudeModels(this.config, signal) : this.codex(signal));
    } catch {
      const previous = this.cache.get(agent)?.catalog;
      const fallback = previous || (await agentModels(agent));
      const name = agent === 'claude' ? 'Claude Code' : 'Codex';
      return {
        ...fallback,
        stale: true,
        source:
          agent === 'claude' && !fallback.fetchedAt
            ? 'Catalogo Claude Code non disponibile. Mostro gli alias senza versione.'
            : fallback.models.length
              ? `Aggiornamento non riuscito: catalogo salvato, potrebbe non includere le ultime versioni. Verifica la CLI ${name} e riprova.`
              : `Catalogo non disponibile. Verifica la CLI ${name} e il suo accesso, oppure inserisci un ID modello.`,
      };
    }
  }

  private async codex(signal: AbortSignal): Promise<AgentCatalog> {
    const rpc = codexRpc(
      this.config.codexBin,
      ['app-server', '--listen', 'stdio://'],
      this.config.dataDir,
      agentEnvironment(this.config),
      signal,
      () => {},
    );
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'personal_agent_models', version: '0.1.0' },
        capabilities: {},
      });
      rpc.notify('initialized');
      const models = new Map<string, AgentModel>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = pageSchema.parse(
          await rpc.request('model/list', {
            limit: 100,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          }),
        );
        for (const model of result.data) {
          if (model.hidden || !modelSchema.safeParse(model.model).success) continue;
          models.set(model.model, {
            id: model.model,
            name: model.displayName.trim().slice(0, 160) || model.model,
            description: (model.description || '').slice(0, 500),
            efforts: (model.supportedReasoningEfforts || [])
              .map((level) => level.reasoningEffort)
              .filter((effort): effort is Effort => effortLevels.codex.includes(effort as Effort)),
            defaultEffort: effortLevels.codex.includes(model.defaultReasoningEffort as Effort)
              ? (model.defaultReasoningEffort as Effort)
              : undefined,
            modalities: model.inputModalities || ['text', 'image'],
          });
        }
        if (!result.nextCursor) {
          // App-server does not expose context windows. Retain the CLI cache's
          // metadata only for exact model IDs returned by the current catalog.
          const local = await agentModels('codex');
          return {
            models: [...models.values()].map((model) => ({
              ...model,
              contextWindow: local.models.find((entry) => entry.id === model.id)?.contextWindow,
            })),
            fetchedAt: new Date().toISOString(),
            stale: false,
            source: 'Catalogo della CLI Codex. Disponibilità dipendente dalla subscription.',
          };
        }
        if (cursors.has(result.nextCursor)) throw new Error('Repeated catalog cursor');
        cursors.add(result.nextCursor);
        cursor = result.nextCursor;
      }
      throw new Error('Catalog pagination limit exceeded');
    } finally {
      await rpc.close();
    }
  }

  async close() {
    this.controller.abort();
    await Promise.allSettled(this.pending.values());
  }
}
