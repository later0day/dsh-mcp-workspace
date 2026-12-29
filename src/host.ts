/**
 * Thin adapter over the DSH host services the MCP tools use. Required
 * services come from the plugin's `inject`; optional ones (goals, commands,
 * userQuestions, llm) are looked up on use so the plugin still loads on a
 * profile that lacks them and the tool reports the gap instead.
 * @module dsh-mcp-workspace/host
 */

import type {
  AgentLike, AgentPresetsLike, CommandsLike, GoalsLike, LlmLike, ModelCatalog, ModelControllerLike, ModelSelection,
  PermissionPresetsLike, SessionControllerLike, WorkspaceControllerLike, WorkspaceLike, WorkspaceRegistryLike,
} from './types.ts'

/** A user-facing refusal (scope, missing service, bad argument). */
export class ToolError extends Error {}

/** The plugin context as the adapter reads it. */
export interface HostContext {
  readonly workspaceRegistry: WorkspaceRegistryLike
  readonly sessionController: SessionControllerLike
  get?(name: string): unknown
}

/** Host-service adapter shared by every endpoint. */
export class Host {
  constructor(private readonly ctx: HostContext) {}

  get workspaces(): WorkspaceRegistryLike { return this.ctx.workspaceRegistry }
  get sessions(): SessionControllerLike { return this.ctx.sessionController }

  private optional<T>(name: string, feature: string): T {
    const service = this.ctx.get?.(name) as T | undefined
    if (service === undefined || service === null) throw new ToolError(`${feature} is not available on this DSH profile (service '${name}' missing)`)
    return service
  }

  get workspaceController(): WorkspaceControllerLike { return this.optional('workspaceController', 'project rename') }
  get agentPresets(): AgentPresetsLike { return this.optional('agentPresets', 'agent modes') }
  get permissionPresets(): PermissionPresetsLike { return this.optional('permissionPresets', 'permission presets') }
  get goals(): GoalsLike { return this.optional('goals', 'goal mode') }
  get commands(): CommandsLike { return this.optional('commands', 'slash commands') }
  get userQuestions(): { answer(agent: AgentLike, callId: string, answer: unknown): boolean } {
    return this.optional('userQuestions', 'question answering')
  }
  private get llm(): LlmLike { return this.optional('llm', 'model selection') }

  /**
   * Read the deployment model catalog from alpha.4's models-domain service,
   * falling back to alpha.3's Session controller method.
   */
  async modelCatalog(): Promise<ModelCatalog> {
    const models = this.ctx.get?.('modelController') as ModelControllerLike | undefined
    if (models !== undefined && models !== null) return models.catalog()
    const legacy = this.sessions.modelCatalog
    if (legacy !== undefined) return legacy.call(this.sessions)
    throw new ToolError("model discovery is not available on this DSH profile (service 'modelController' missing)")
  }

  /** The Workspace, or a refusal when it was deleted. */
  workspace(id: string): WorkspaceLike {
    const workspace = this.workspaces.get(id)
    if (workspace === undefined) throw new ToolError(`project ${id} no longer exists`)
    return workspace
  }

  /** Resolve legacy paths or rc1 environments without hiding modern lookup errors. */
  workspacePath(workspace: WorkspaceLike): string {
    if (workspace.defaultEnvironmentId !== undefined) {
      const environments = this.workspaces.environments
      if (environments === undefined) {
        throw new ToolError(`workspace ${workspace.id} has a default environment but environment registry is unavailable`)
      }
      return environments.mainDirectory(workspace.defaultEnvironmentId)
    }
    if (workspace.path !== undefined) return workspace.path
    throw new ToolError(`workspace ${workspace.id} has no path or default environment`)
  }

  /** Refuse a session id outside the Workspace. */
  owned(workspaceId: string, sessionId: string): string {
    if (!this.workspace(workspaceId).sessionIds.includes(sessionId)) {
      throw new ToolError(`session ${sessionId} does not belong to this project`)
    }
    return sessionId
  }

  /** Live Agent of a session (resuming it when cold). */
  async agent(sessionId: string): Promise<AgentLike> {
    const result = await this.sessions.resolveAgent(sessionId)
    if ('agent' in result) return result.agent
    const error = result.error
    throw new ToolError(`session ${sessionId} has no live agent: ${typeof error === 'string' ? error : error.message ?? error.code ?? 'unavailable'}`)
  }

  /**
   * Select a model for ONE session. Unlike `session/selectModel`, this does
   * not save the host-wide default model (the web UI's choice stays intact).
   */
  async selectModel(sessionId: string, selection: ModelSelection): Promise<ModelSelection> {
    const catalog = await this.modelCatalog()
    const model = catalog.groups.find(group => group.id === selection.provider)?.models.find(entry => entry.id === selection.model)
    if (model === undefined) throw new ToolError(`model ${selection.provider}/${selection.model} is not in the catalog (see list_models)`)
    if (selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort)) {
      throw new ToolError(`model ${selection.provider}/${selection.model} does not support reasoning effort '${selection.reasoningEffort}'`)
    }
    const agent = await this.agent(sessionId)
    await this.llm.resolveCallConfig(selection)
    agent.model.select(selection)
    return selection
  }

  /** Switch a session's permission preset (sandbox + approval policy). */
  async setPermission(sessionId: string, preset: string): Promise<void> {
    const known = this.permissionPresets.catalog().options.map(option => option.value)
    if (!known.includes(preset)) throw new ToolError(`unknown permission preset '${preset}' (one of: ${known.join(', ')})`)
    await this.agent(sessionId)
    this.permissionPresets.setPreset({ sessionId, preset })
  }
}
