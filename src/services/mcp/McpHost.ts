import * as vscode from 'vscode';
import { LlmClient } from '../../llm/client';
import { llmConfigFromSettings } from '../../config/settings';
import { logger } from '../logger';
import { toLlmMessages } from './McpSampling';
import type { McpHostHandlers, McpServerRequest } from './types';

/**
 * Host side of the server→client requests an MCP server can make: sampling
 * (ask the configured model to complete a prompt), elicitation (ask the user
 * for structured input) and roots (which folders this workspace exposes).
 *
 * The protocol plumbing lives in McpClient; this module only decides how to
 * answer. Sampling is opt-in via `adoCode.mcp.sampling.enabled` because it
 * spends the user's model quota on behalf of a third-party server.
 */

const SAMPLING_SETTING = 'mcp.sampling.enabled';

/** Servers the user allowed for the rest of this session. */
const samplingGrants = new Set<string>();

function samplingEnabled(): boolean {
  return vscode.workspace.getConfiguration('adoCode').get<boolean>(SAMPLING_SETTING, false) === true;
}

async function askSamplingConsent(request: McpServerRequest, model: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    `MCP server "${request.server}" wants to send a prompt to ${model}.`,
    { modal: true, detail: 'Sampling spends your model quota on behalf of the server.' },
    'Allow once',
    `Always allow "${request.server}"`,
    'Deny',
  );
  if (answer === 'Deny' || answer === undefined) return false;
  if (answer !== 'Allow once') samplingGrants.add(request.server);
  return true;
}

async function handleSampling(request: McpServerRequest): Promise<any> {
  if (!samplingEnabled()) {
    throw new Error('sampling is disabled — set adoCode.mcp.sampling.enabled to allow it');
  }

  const messages = toLlmMessages(request.params);
  if (!messages.length) throw new Error('the sampling request carried no text messages');

  const config = llmConfigFromSettings();
  if (!config?.apiUrl || !config?.model) throw new Error('no language model is configured');

  if (!samplingGrants.has(request.server) && !(await askSamplingConsent(request, config.model))) {
    throw new Error('the user declined the sampling request');
  }

  const client = new LlmClient(config);
  let text = '';
  for await (const chunk of client.streamChat(messages)) {
    if (chunk.content) text += chunk.content;
  }
  if (!text.trim()) throw new Error('the model returned an empty completion');

  return {
    model: config.model,
    role: 'assistant',
    content: { type: 'text', text },
    stopReason: 'endTurn',
  };
}

type PropertyAnswer = { value: any } | null | undefined;

/** One elicitation property → an input box or quick pick. */
async function askProperty(name: string, property: any, required: boolean): Promise<PropertyAnswer> {
  const title = property?.description || property?.title || name;

  if (Array.isArray(property?.enum)) {
    const picked = await vscode.window.showQuickPick(
      property.enum.map((value: any) => String(value)),
      { title, placeHolder: title, ignoreFocusOut: true },
    );
    if (picked === undefined) return undefined;
    return { value: picked };
  }

  if (property?.type === 'boolean') {
    const picked = await vscode.window.showQuickPick(['Yes', 'No'], {
      title,
      placeHolder: title,
      ignoreFocusOut: true,
    });
    if (picked === undefined) return undefined;
    return { value: picked === 'Yes' };
  }

  const numeric = property?.type === 'number' || property?.type === 'integer';
  const raw = await vscode.window.showInputBox({
    title,
    prompt: title,
    placeHolder: property?.type ?? 'string',
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value && !required) return undefined;
      if (!value) return 'This field is required';
      if (numeric && !Number.isFinite(Number(value))) return 'Enter a number';
      return undefined;
    },
  });
  if (raw === undefined) return undefined;
  if (!raw) return required ? undefined : null;
  if (!numeric) return { value: raw };
  return { value: property?.type === 'integer' ? Math.trunc(Number(raw)) : Number(raw) };
}

async function handleElicit(request: McpServerRequest): Promise<any> {
  const params = request.params ?? {};
  const message = typeof params.message === 'string' && params.message ? params.message : 'The server requests input';
  const properties: Record<string, any> = params.requestedSchema?.properties ?? {};
  const required: string[] = Array.isArray(params.requestedSchema?.required) ? params.requestedSchema.required : [];
  const names = Object.keys(properties);

  const answer = await vscode.window.showInformationMessage(
    `${request.server}: ${message}`,
    { modal: true, detail: names.length ? `Fields: ${names.join(', ')}` : undefined },
    'Provide input',
    'Decline',
  );
  if (answer !== 'Provide input') return { action: 'decline' };

  if (!names.length) return { action: 'accept', content: {} };

  const content: Record<string, any> = {};
  for (const name of names) {
    const result = await askProperty(name, properties[name], required.includes(name));
    if (result === undefined) return { action: 'cancel' };
    if (result) content[name] = result.value;
  }
  return { action: 'accept', content };
}

async function handleRoots(): Promise<any> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return {
    roots: folders.map((folder) => ({ uri: folder.uri.toString(), name: folder.name })),
  };
}

/** Build the host handlers handed to every MCP client this extension creates. */
export function createMcpHostHandlers(): McpHostHandlers {
  return {
    sampling: async (request) => {
      try {
        return await handleSampling(request);
      } catch (err) {
        logger.warn(`MCP sampling (${request.server}): ${(err as Error)?.message}`);
        throw err;
      }
    },
    samplingEnabled,
    elicit: handleElicit,
    roots: handleRoots,
  };
}
